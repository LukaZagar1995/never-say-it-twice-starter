// Slice 3 end to end: the shell fast path and Node behind it, on real throwaway git repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emptyLedger, addRule, saveLedger, loadLedger } from '../lib/ledger.mjs';
import { NESTED_ENV } from '../lib/model.mjs';
import { fastKey } from '../lib/checkpoint.mjs';
import { loadPending, localViolationCounts, rewakeMessage } from '../lib/pending.mjs';
import { SAYS_TESTING, TEST_COMMANDS } from './fixtures.mjs';

const solution = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hook = (name) => path.join(solution, 'hooks', name);
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function env(extra = {}) {
  const e = { ...process.env, ...GIT_ID, ...extra };
  for (const k of ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'NSIT_PROJECT_DIR', NESTED_ENV, 'NSIT_DATA_DIR', 'NSIT_CLAUDE_BIN', 'NSIT_ROOT', 'NSIT_REVIEW_TIMEOUT_MS']) {
    if (!(k in extra)) delete e[k];
  }
  return e;
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (root, file, content) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};

const NO_LOG = { text: 'Use the logger in src, never console.log', why: 'logs leak user data', scope: { paths: ['src/**'] }, check: { kind: 'forbid-pattern', pattern: 'console\\.log\\(' } };

/** A git project with one commit and the given rules in its ledger. */
function project(rules = [NO_LOG], { packageJson = null } = {}) {
  const root = tmp('nsit-cp-');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/app.js', 'export const app = 1;\n');
  if (packageJson) write(root, 'package.json', JSON.stringify(packageJson));
  const ledger = emptyLedger();
  const ids = rules.map((r) => addRule(ledger, r, { git: { branch: 'main', commit: 'abc1234' } }).id);
  saveLedger(root, ledger);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  return { root, ids, data: tmp('nsit-data-') };
}

function run(p, mode, toolInput, { tool = mode === 'bash' ? 'Bash' : 'Write', extra = {}, sid = 's1', path: PATH } = {}) {
  const r = spawnSync(hook('pretool.sh'), [mode], {
    input: JSON.stringify({ session_id: sid, cwd: p.root, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput }),
    encoding: 'utf8',
    cwd: p.root,
    env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root, ...(PATH ? { PATH } : {}), ...extra }),
  });
  assert.equal(r.status, 0, r.stderr);
  if (!r.stdout.trim()) return null;
  return JSON.parse(r.stdout).hookSpecificOutput;
}
const bash = (p, command, opts) => run(p, 'bash', { command }, opts);
const rulesOf = (p) => loadLedger(p.root).rules;
/** Violations recorded on this machine (the batch and kept-local ones) for the project's i-th rule. */
const countOf = (p, i = 0) => localViolationCounts(p.data, p.root).get(p.ids[i]) || 0;
const lastRecorded = (p) => loadPending(p.data, p.root).violations.at(-1);
/** Checkpoints never touch the project's files: the ledger is written only when the batch is approved. */
const assertLedgerUntouched = (p) => {
  assert.equal(git(p.root, 'status', '--porcelain', '.claude'), '');
  assert.ok(rulesOf(p).every((r) => !r.violations));
};

/** A PATH whose `node` records every call, so a test can see whether the shell fast path ran Node. */
function countingNode() {
  const dir = tmp('nsit-bin-');
  const log = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\necho x >> '${log}'\nexec '${process.execPath}' "$@"\n`);
  fs.chmodSync(path.join(dir, 'node'), 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0) };
}

/** A stand-in for `claude` that answers the review, records the nesting guard, and can fail or hang. */
function fakeClaude(answer, { fail = false, sleep = 0 } = {}) {
  const dir = tmp('nsit-fake-');
  const log = path.join(dir, 'nested.txt');
  const req = path.join(dir, 'request.txt');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(out, JSON.stringify({ type: 'result', is_error: false, result: answer }));
  fs.writeFileSync(
    path.join(dir, 'claude'),
    `#!/bin/sh\ncat > '${req}'\nprintf '%s' "$${NESTED_ENV}" >> '${log}'\n${sleep ? `sleep ${sleep}\n` : ''}${fail ? 'exit 1' : `cat '${out}'`}\n`
  );
  fs.chmodSync(path.join(dir, 'claude'), 0o755);
  return { bin: path.join(dir, 'claude'), calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0), nested: () => fs.readFileSync(log, 'utf8'), request: () => fs.readFileSync(req, 'utf8') };
}

test('fast path: ordinary commands, and every call in a project without rules, never start Node', () => {
  const p = project();
  const node = countingNode();
  bash(p, 'git status', { path: node.PATH }); // first call writes the cache
  const before = node.calls();
  for (const c of ['ls -la', 'git status', 'git diff', 'cat src/app.js', 'grep -r app src', 'pnpm add lodash']) {
    assert.equal(bash(p, c, { path: node.PATH }), null, c);
  }
  assert.equal(run(p, 'edit', { file_path: path.join(p.root, 'src/x.js'), content: 'x' }, { path: node.PATH }), null);
  assert.equal(node.calls(), before, 'no Node for ordinary commands or edits while no rule is checked at edit time');

  const bare = { root: tmp('nsit-none-'), data: tmp('nsit-data-') };
  git(bare.root, 'init', '-q');
  assert.equal(bash(bare, 'git commit -m x', { path: node.PATH }), null);
  assert.equal(node.calls(), before, 'no ledger: nothing to check');
  assert.ok(fs.existsSync(path.join(p.data, 'fast', `${fastKey(p.root)}.flags`)), 'the shell and Node agree on the cache name');
});

test('fast path: every commit, push, PR and test command reaches Node', () => {
  const p = project([NO_LOG], { packageJson: { scripts: { serve: 'node server.js', qa: 'jest --ci' } } });
  const node = countingNode();
  bash(p, 'git status', { path: node.PATH });
  const extra = ['git commit -m x', 'git add -A && git commit -m x', 'git push', 'gh pr create --fill', 'node server.js', 'pnpm serve', 'yarn qa'];
  for (const c of [...TEST_COMMANDS, ...extra]) {
    const n = node.calls();
    bash(p, c, { path: node.PATH });
    assert.equal(node.calls(), n + 1, `the shell filter skipped: ${c}`);
  }
});

test('commit checkpoint: blocked with the rule and file:line, counted, then allowed once the code is fixed', () => {
  const p = project();
  write(p.root, 'src/app.js', 'export const app = 1;\nconsole.log(app);\n');
  git(p.root, 'add', '-A');
  const out = bash(p, 'git commit -m "add app log"');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /blocked this commit/);
  assert.match(out.permissionDecisionReason, new RegExp(`\\[${p.ids[0]}\\] Use the logger in src, never console\\.log`));
  assert.match(out.permissionDecisionReason, /src\/app\.js:2: console\.log\(app\);/);
  assert.match(out.permissionDecisionReason, /why: logs leak user data/);
  assert.equal(countOf(p), 1);
  const v = lastRecorded(p);
  assert.deepEqual({ ruleId: v.ruleId, checkpoint: v.checkpoint, where: v.where, vid: v.vid }, { ruleId: p.ids[0], checkpoint: 'commit', where: 'src/app.js:2', vid: 'v1' });
  assertLedgerUntouched(p);

  assert.equal(bash(p, 'git commit -m "add app log"').permissionDecision, 'deny', 'retrying unchanged is blocked again');
  assert.equal(countOf(p), 1, 'the same violation is counted once per session');

  write(p.root, 'src/app.js', 'export const app = 1;\nlogger.info(app);\n');
  git(p.root, 'add', '-A');
  assert.equal(bash(p, 'git commit -m "add app log"'), null);
});

test('commit checkpoint: only staged lines, unless the same command stages everything; scope is respected', () => {
  const p = project();
  write(p.root, 'src/new.js', 'console.log("untracked")\n');
  write(p.root, 'scripts/dev.js', 'console.log("outside the rule scope")\n');
  git(p.root, 'add', 'scripts/dev.js');
  assert.equal(bash(p, 'git commit -m "dev script"'), null, 'unstaged / untracked lines are not in this commit');
  const out = bash(p, 'git add -A && git commit -m "all"');
  assert.match(out.permissionDecisionReason, /src\/new\.js:1/);
  assert.doesNotMatch(out.permissionDecisionReason, /scripts\/dev\.js/);
});

test('2nd violation: blocked at edit time; hard rules are blocked at edit time from the start', () => {
  const p = project([NO_LOG, { text: 'Never call eval', strength: 'block', check: { kind: 'forbid-pattern', pattern: '\\beval\\(' } }]);
  const file = path.join(p.root, 'src/b.js');
  assert.equal(run(p, 'edit', { file_path: file, content: 'console.log(1)\n' }), null, 'not broken yet: no edit-time check');
  const hard = run(p, 'edit', { file_path: file, content: 'eval(code)\n' });
  assert.equal(hard.permissionDecision, 'deny');
  assert.match(hard.permissionDecisionReason, /blocked this edit/);

  write(p.root, 'src/b.js', 'console.log(1)\n');
  assert.equal(bash(p, 'git add -A && git commit -m b').permissionDecision, 'deny');
  write(p.root, 'src/b.js', 'logger.info(1)\n');

  const again = run(p, 'edit', { file_path: 'src/b.js', old_string: 'logger.info(1)', new_string: 'logger.info(1)\nconsole.log(2)' }, { tool: 'Edit', sid: 's2' });
  assert.equal(again.permissionDecision, 'deny');
  assert.match(again.permissionDecisionReason, /src\/b\.js:2: console\.log\(2\)/);
  assert.match(again.permissionDecisionReason, /broken 1 time\(s\) before/);
  assert.equal(countOf(p), 2);
  assert.equal(lastRecorded(p).checkpoint, 'edit');
  assertLedgerUntouched(p);
  assert.equal(run(p, 'edit', { file_path: path.join(p.root, 'scripts/x.js'), content: 'console.log(3)\n' }), null, 'out of scope');
  assert.equal(run(p, 'edit', { file_path: file, old_string: 'logger.info(1)', new_string: 'logger.debug(1)' }, { tool: 'Edit' }), null);
});

test('local testing: test runners and app starts (seeded from package.json) check the uncommitted diff', () => {
  const p = project([NO_LOG], { packageJson: { scripts: { serve: 'node server.js', test: 'node --test' } } });
  write(p.root, 'src/app.js', 'export const app = 1;\nconsole.log("debug");\n');
  for (const c of ['npm test', 'npx expo start', 'node server.js', 'pnpm serve', 'xcodebuild -scheme App build']) {
    const out = bash(p, c);
    assert.equal(out && out.permissionDecision, 'deny', c);
    assert.match(out.permissionDecisionReason, /blocked this test run \/ app start/);
  }
  assert.equal(bash(p, 'npm install'), null);
  const tool = run(p, 'tool', { action: 'screenshot' }, { tool: 'mcp__Claude_Code_iOS_Simulator__control' });
  assert.match(tool.permissionDecisionReason, /blocked testing/);
  assert.equal(countOf(p), 1, 'one violation, however many checkpoints saw it');
  write(p.root, 'src/app.js', 'export const app = 1;\n');
  assert.equal(bash(p, 'npm test'), null);
  assert.equal(run(p, 'tool', { url: 'http://localhost:3000' }, { tool: 'mcp__Claude_Browser__navigate' }), null);
});

test('forbid-command: checked on every Bash command, behind the fast path', () => {
  const p = project([{ text: 'Use pnpm, never npm', check: { kind: 'forbid-command', pattern: '(^|[;&|]\\s*)npm\\s' } }]);
  const node = countingNode();
  const out = bash(p, 'cd web && npm install lodash', { path: node.PATH });
  assert.match(out.permissionDecisionReason, /blocked this command/);
  assert.match(out.permissionDecisionReason, /use a command that keeps the rule/);
  assert.equal(lastRecorded(p).checkpoint, 'command');
  const n = node.calls();
  assert.equal(bash(p, 'ls -la', { path: node.PATH }), null);
  assert.equal(node.calls(), n, 'a command without the anchor word skips Node');
  assert.equal(bash(p, 'pnpm add lodash', { path: node.PATH }), null);
});

function pushable(rules) {
  const p = project(rules);
  const remote = tmp('nsit-remote-');
  git(remote, 'init', '-q', '--bare');
  git(p.root, 'remote', 'add', 'origin', remote);
  git(p.root, 'push', '-q', '-u', 'origin', 'main');
  return p;
}

test('push checkpoint: checks only commits not yet pushed; the net diff decides', () => {
  const p = pushable([NO_LOG]);
  write(p.root, 'src/a.js', 'console.log(1)\n');
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'committed without the plugin');
  const out = bash(p, 'git push');
  assert.match(out.permissionDecisionReason, /blocked this push/);
  assert.match(out.permissionDecisionReason, /src\/a\.js:1/);
  write(p.root, 'src/a.js', 'logger.info(1)\n');
  git(p.root, 'commit', '-qam', 'fix');
  assert.equal(bash(p, 'git push'), null);
  git(p.root, 'push', '-q');
  assert.equal(bash(p, 'git push'), null, 'nothing left to push');
});

const PROSE = { text: 'Keep HTTP handlers thin: no database queries in src/routes', scope: { paths: ['src/routes/**'] } };

test('prose review at push / PR: a clear finding blocks; same diff reviewed once; runs nested and masked', () => {
  const p = pushable([PROSE]);
  const secret = 'gh' + 'p_' + 'A'.repeat(20) + '1234567890ab';
  write(p.root, 'src/routes/users.js', `const rows = db.query("select * from users");\nconst token = "${secret}";\n`);
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'users route');
  const id = p.ids[0];
  const fake = fakeClaude(
    JSON.stringify([
      { id, file: 'src/routes/users.js', line: 1, violates: true, reason: 'database query inside a route handler' },
      { id, file: 'src/routes/users.js', line: 2, violates: false, reason: 'not a query' },
      { id: 'rnope', file: 'x', line: 1, violates: true },
    ])
  );
  const extra = { NSIT_CLAUDE_BIN: fake.bin };
  const out = bash(p, 'git push', { extra });
  assert.match(out.permissionDecisionReason, /blocked this push/);
  assert.match(out.permissionDecisionReason, /src\/routes\/users\.js:1: database query inside a route handler/);
  assert.doesNotMatch(out.permissionDecisionReason, /users\.js:2|rnope/, 'only "violates": true about a known rule counts');
  assert.equal(fake.nested(), '1', 'the review runs with NSIT_NESTED=1');
  assert.ok(!fake.request().includes(secret), 'secrets are masked before the model sees the diff');
  assert.match(fake.request(), new RegExp(`${id} \\[src/routes/\\*\\*\\] Keep HTTP handlers thin`));
  assert.equal(lastRecorded(p).checkpoint, 'push');

  bash(p, 'gh pr create --title "Users" --body "adds users"', { extra });
  assert.equal(fake.calls(), 1, 'push then PR on the same diff: one model call');

  const clean = fakeClaude('[]');
  write(p.root, 'src/routes/users.js', 'const rows = usersRepo.all();\n');
  git(p.root, 'commit', '-qam', 'move the query out');
  assert.equal(bash(p, 'git push', { extra: { NSIT_CLAUDE_BIN: clean.bin } }), null);
  assert.equal(bash(p, 'git commit --allow-empty -m x', { extra: { NSIT_CLAUDE_BIN: clean.bin } }), null);
  assert.equal(clean.calls(), 1, 'commits never call the model (D11)');
});

test('fails open: no node, no git, no claude, a failing / hanging / garbled model, a broken ledger, nested', () => {
  const p = pushable([NO_LOG, PROSE]);
  write(p.root, 'src/routes/a.js', 'db.query(1)\n');
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'route');
  for (const bin of ['/nonexistent/claude', fakeClaude('', { fail: true }).bin, fakeClaude('not json at all').bin]) {
    assert.equal(bash(p, 'git push', { extra: { NSIT_CLAUDE_BIN: bin } }), null, bin);
  }
  const slow = fakeClaude(JSON.stringify([{ id: p.ids[1], file: 'src/routes/a.js', line: 1, violates: true }]), { sleep: 5 });
  const t0 = Date.now();
  assert.equal(bash(p, 'git push', { extra: { NSIT_CLAUDE_BIN: slow.bin, NSIT_REVIEW_TIMEOUT_MS: '500' } }), null);
  assert.ok(Date.now() - t0 < 4000, 'a model past its timeout is abandoned');

  write(p.root, 'src/app.js', 'console.log(1)\n');
  git(p.root, 'add', '-A');
  const bin = tmp('nsit-bin-');
  for (const tool of ['sh', 'cat', 'grep', 'tr', 'dirname', 'git']) {
    const found = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
    fs.symlinkSync(found, path.join(bin, tool));
  }
  assert.equal(bash(p, 'git commit -m x', { path: bin }), null, 'no Node: allowed silently');
  const noGit = tmp('nsit-bin-');
  fs.symlinkSync(process.execPath, path.join(noGit, 'node'));
  for (const tool of ['sh', 'cat', 'grep', 'tr', 'dirname']) fs.symlinkSync(fs.readlinkSync(path.join(bin, tool)), path.join(noGit, tool));
  assert.equal(bash(p, 'git commit -m x', { path: noGit }), null, 'no git: allowed silently');
  assert.equal(bash(p, 'git commit -m x', { extra: { [NESTED_ENV]: '1' } }), null, 'inside our own model call: nothing');
  assert.equal(bash(p, 'git commit -m x', { extra: { CLAUDE_PLUGIN_DATA: '' } }), null);
  fs.writeFileSync(path.join(p.root, '.claude/never-say-it-twice/ledger.json'), '{ broken');
  assert.equal(bash(p, 'git commit -m x'), null, 'unreadable ledger: allowed');
  assert.equal(run(p, 'edit', { file_path: 'src/app.js', content: 'console.log(1)' }), null);
});

test('prompt: "the feature is done, I\'ll test it" reports broken rules as short context, never blocks', () => {
  const p = project();
  write(p.root, 'src/app.js', 'export const app = 1;\nconsole.log(app);\n');
  const prompt = (text, sid = 's1') =>
    spawnSync(hook('prompt.sh'), {
      input: JSON.stringify({ session_id: sid, cwd: p.root, prompt: text }),
      encoding: 'utf8',
      cwd: p.root,
      env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }),
    });
  const r = prompt("The feature is done, I'll test it");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /before testing, the uncommitted changes break 1 project rule/);
  assert.match(r.stdout, /src\/app\.js:2/);
  assert.ok(r.stdout.length / 4 < 150, `${Math.ceil(r.stdout.length / 4)} tokens`);
  assert.equal(lastRecorded(p).checkpoint, 'prompt');
  assertLedgerUntouched(p);
  for (const words of SAYS_TESTING) assert.match(prompt(words, 'other').stdout, /before testing/, `shell filter dropped: ${words}`);
  assert.equal(prompt('Rename the button to Save').stdout, '');
  write(p.root, 'src/app.js', 'export const app = 1;\n');
  assert.doesNotMatch(prompt('ok, test it').stdout, /before testing/, 'nothing broken: no report (D4)');
});

test('violations go through the batch: offered in the next session, Approve writes the ledger', () => {
  const p = project();
  write(p.root, 'src/app.js', 'console.log(1);\n');
  git(p.root, 'add', '-A');
  assert.equal(bash(p, 'git commit -m x', { sid: 'a' }).permissionDecision, 'deny');
  const prompt = (text, sid) =>
    spawnSync(hook('prompt.sh'), {
      input: JSON.stringify({ session_id: sid, cwd: p.root, prompt: text }),
      encoding: 'utf8',
      cwd: p.root,
      env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }),
    }).stdout;
  assert.equal(prompt('Rename the button', 'a'), '', 'not offered in the session that was just blocked');
  const offer = prompt('Rename the button', 'b');
  assert.match(offer, new RegExp(`rule ${p.ids[0]} broken 1× \\(commit src/app\\.js:1\\) \\[v1\\]`));
  assert.match(offer, /Approve writes them into the ledger history; Don.t keeps them on this machine only/);
  assert.ok(offer.length / 4 < 150, `${Math.ceil(offer.length / 4)} tokens`);
  assert.equal(prompt('Rename the button', 'b'), '', 'offered once per session');
  assertLedgerUntouched(p);

  const nsit = (...args) =>
    spawnSync(path.join(solution, 'bin', 'nsit'), args, { cwd: p.root, encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: p.data }) });
  assert.match(nsit('pending', 'list').stdout, /\[v1\] \d{4}-\d{2}-\d{2} commit src\/app\.js:1/);
  assert.match(nsit('list').stdout, /broken 1 time\(s\) \(1 on this machine only, not in the ledger yet\)/);
  const ledgerBefore = fs.readFileSync(path.join(p.root, '.claude/never-say-it-twice/ledger.json'), 'utf8');
  assert.match(nsit('pending', 'approve').stdout, /Wrote 1 violation\(s\) into the project's rule history \(events\/\)/);
  const [r] = rulesOf(p);
  assert.equal(r.violations, 1);
  assert.deepEqual(r.history.at(-1), { date: r.history.at(-1).date, event: 'violated', checkpoint: 'commit', where: 'src/app.js:1', fromEvent: true });
  // Format 2 (P6): the rule's line doesn't change; the violation is one add-only event file.
  assert.equal(fs.readFileSync(path.join(p.root, '.claude/never-say-it-twice/ledger.json'), 'utf8'), ledgerBefore);
  const events = fs.readdirSync(path.join(p.root, '.claude/never-say-it-twice/events'));
  assert.equal(events.length, 1);
  assert.match(events[0], new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${p.ids[0]}-violated-[0-9a-f]{6}\\.json$`));
  assert.equal(countOf(p), 0, 'moved, not copied: counted once');
  assert.equal(run(p, 'edit', { file_path: 'src/b.js', content: 'console.log(2)\n' }).permissionDecision, 'deny', 'still escalated');
});

test("violations through the batch: Don't do anything keeps them on this machine only, still counted", () => {
  const p = project();
  write(p.root, 'src/app.js', 'console.log(1);\n');
  git(p.root, 'add', '-A');
  bash(p, 'git commit -m x', { sid: 'a' });
  const nsit = (...args) =>
    spawnSync(path.join(solution, 'bin', 'nsit'), args, { cwd: p.root, encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: p.data }) });
  assert.match(nsit('pending', 'discard').stdout, /1 violation\(s\) stay on this machine only/);
  assertLedgerUntouched(p);
  assert.equal(countOf(p), 1);
  assert.equal(loadPending(p.data, p.root).violations.length, 0, 'never offered again');
  assert.ok(!fs.existsSync(path.join(p.data, 'pending')) || !fs.readdirSync(path.join(p.data, 'pending')).length);
  assert.equal(run(p, 'edit', { file_path: 'src/b.js', content: 'console.log(2)\n' }, { sid: 'b' }).permissionDecision, 'deny', 'still escalated');
  assert.equal(countOf(p), 2);
});

test('the wake-up after capture offers waiting violations in the same batch', () => {
  const msg = rewakeMessage(
    [{ pid: 'p1', text: 'Use pnpm.', scope: { paths: [] } }],
    [{ vid: 'v1', ruleId: 'r1234', checkpoint: 'commit', where: 'src/a.js:3' }, { vid: 'v2', ruleId: 'r1234', checkpoint: 'edit', where: 'src/b.js:1' }]
  );
  assert.match(msg, /Use pnpm\. \[p1\]/);
  assert.match(msg, /rule r1234 broken 2× \(commit src\/a\.js:3, edit src\/b\.js:1\) \[v1 v2\]/);
  assert.ok(msg.length / 4 < 150);
});
