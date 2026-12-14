// Slice 7: rules across parallel branches and pending PRs (design P1–P12). Real throwaway git repositories, a bare
// "origin", worktrees, and a stand-in `claude` for the model's verdicts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  emptyLedger, addRule, saveLedger, loadLedger, formatLedger, storedRule, ruleText, convertV1, resolveRuleId,
  expireRule, recordViolation, LedgerTooNewError, LEDGER_REL,
} from '../lib/ledger.mjs';
import { violationCounts, readEvents } from '../lib/events.mjs';
import { renderAll } from '../lib/render.mjs';
import { loadAnchorCache } from '../lib/anchors.mjs';
import { loadPending } from '../lib/pending.mjs';
import { onSessionStart } from '../lib/session.mjs';
import {
  similarWording, sameWording, scopesOverlap, globsOverlap, candidatePairs, scanBranches, checkBranches,
  judgeMergedPairs, mergedPairs, prSummary, parseVerdicts, PR_SUMMARY_TITLE,
} from '../lib/branches.mjs';
import { mergeRules, ledgerOfText, resolveMerge } from '../lib/resolve.mjs';
import * as driver from '../export/merge-ledger.mjs';
import { run as runCheck } from '../export/check.mjs';
import { NESTED_ENV } from '../lib/model.mjs';

const solution = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const GIT_ID = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const CLEAN = ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'NSIT_PROJECT_DIR', NESTED_ENV, 'NSIT_DATA_DIR', 'NSIT_CLAUDE_BIN', 'NSIT_ROOT', 'NSIT_NO_MODEL', 'NSIT_NO_FETCH', 'NSIT_NO_BRANCHES', 'CLAUDE_CODE_SESSION_ID'];
function env(extra = {}) {
  const e = { ...process.env, ...GIT_ID, ...extra };
  for (const k of CLEAN) if (!(k in extra)) delete e[k];
  return e;
}
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitTry = (cwd, ...a) => spawnSync('git', a, { cwd, env: env(), encoding: 'utf8' });
const write = (root, f, c) => {
  fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
  fs.writeFileSync(path.join(root, f), c);
};
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const nsit = (root, args, extra = {}) => {
  const r = spawnSync(path.join(solution, 'bin', 'nsit'), args, { cwd: root, encoding: 'utf8', env: env(extra) });
  return { ...r, out: r.stdout + r.stderr };
};

/** Adds rules with chosen ids (so a test knows where they sort), saves, renders and commits. */
function put(root, rules, msg = 'rules') {
  const ledger = loadLedger(root);
  for (const { id, ...input } of rules) {
    const r = addRule(ledger, input, { git: { branch: git(root, 'rev-parse', '--abbrev-ref', 'HEAD') } });
    if (id) r.id = id;
  }
  saveLedger(root, ledger);
  renderAll(root, ledger);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', msg);
}

/** A project on main with a bare origin, two base rules (r3…: whole project, r7…: src/**). */
function shop({ base = true } = {}) {
  const origin = tmp('nsit-origin-');
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const root = tmp('nsit-br-');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/api.js', 'export const api = 1;\n');
  write(root, 'CLAUDE.md', '# Shop\n\nOur own notes.\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  if (base) {
    put(root, [
      { id: 'r30000000', text: 'Keep functions small' },
      { id: 'r70000000', text: 'Export one thing per file in src', scope: { paths: ['src/**'] } },
    ]);
  }
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', '-u', 'origin', 'main');
  git(root, 'remote', 'set-head', 'origin', 'main');
  return { root, origin, data: tmp('nsit-data-') };
}

/** A worktree of the shop on a new branch. */
function worktree(p, branch) {
  const wt = path.join(tmp('nsit-wt-'), branch.replace(/\//g, '-'));
  git(p.root, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
  return wt;
}

function fakeClaude(answer, { fail = false } = {}) {
  const dir = tmp('nsit-fake-');
  const log = path.join(dir, 'nested.txt');
  const req = path.join(dir, 'request.txt');
  fs.writeFileSync(path.join(dir, 'out.json'), JSON.stringify({ type: 'result', is_error: false, result: answer }));
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\ncat > '${req}'\nprintf '%s' "$${NESTED_ENV}" >> '${log}'\n${fail ? 'exit 1' : `cat '${path.join(dir, 'out.json')}'`}\n`);
  fs.chmodSync(path.join(dir, 'claude'), 0o755);
  return { bin: path.join(dir, 'claude'), calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0), request: () => fs.readFileSync(req, 'utf8') };
}

/** Runs hooks/pretool.sh bash on a command, as Claude Code would. Returns the hook output object, or null. */
function pretool(cwd, data, command, extra = {}) {
  const r = spawnSync(path.join(solution, 'hooks', 'pretool.sh'), ['bash'], {
    input: JSON.stringify({ session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8', cwd, env: env({ CLAUDE_PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: cwd, ...extra }),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

const rulesIn = (root) => loadLedger(root).rules;
const lineOf = (root, id) => read(root, LEDGER_REL).split('\n').find((l) => l.includes(`"id":"${id}"`)).trim();

// ---- Format 2 --------------------------------------------------------------------------------------------

test('format 2: sorted by id, one rule per line, commas on their own lines; deterministic; derived fields left out', () => {
  const l = emptyLedger();
  const b = addRule(l, { text: 'B rule' });
  b.id = 'rb0000000';
  const a = addRule(l, { text: 'A rule', scope: { paths: ['src/**'] } });
  a.id = 'ra0000000';
  const old = addRule(l, { text: 'Old id rule' });
  old.id = 'r1234';
  a.violations = 3;
  a.anchors = [{ kind: 'glob', value: 'src/**' }];
  const text = formatLedger(l);
  const lines = text.split('\n');
  assert.deepEqual(lines.slice(0, 3), ['{', '  "version": 2,', '  "rules": [']);
  assert.match(lines[3], /^ {4}\{"id":"r1234",/);
  assert.equal(lines[4], '    ,');
  assert.match(lines[5], /^ {4}\{"id":"ra0000000",/);
  assert.equal(lines[6], '    ,');
  assert.match(lines[7], /^ {4}\{"id":"rb0000000",/);
  assert.deepEqual(lines.slice(8), ['  ]', '}', '']);
  assert.doesNotThrow(() => JSON.parse(text));
  assert.ok(!text.includes('violations') && !text.includes('anchors'), 'counts and anchors are not stored');
  const reversed = { rules: [...l.rules].reverse() };
  assert.equal(formatLedger(reversed), text, 'same bytes whatever the order in memory');
  // Key order is fixed, so a line written on one branch is byte-identical when re-written on another.
  const shuffled = Object.fromEntries(Object.entries(storedRule(a)).reverse());
  assert.equal(ruleText(shuffled), ruleText(a));
  assert.match(addRule(l, { text: 'New' }).id, /^r[0-9a-f]{8}$/, 'new ids: r + 8 hex');
  assert.equal(formatLedger(emptyLedger()), '{\n  "version": 2,\n  "rules": []\n}\n');
});

test('ids: an unambiguous prefix works everywhere an id does; old 4-hex ids keep working', () => {
  const l = emptyLedger();
  for (const id of ['r3f9a0c21', 'r3f9b1111', 'r3f9a', 'r77aa0000']) Object.assign(addRule(l, { text: `rule ${id}` }), { id });
  assert.equal(resolveRuleId(l, 'r3f9a'), 'r3f9a', 'an exact old id wins over a longer id it prefixes');
  assert.equal(resolveRuleId(l, 'r3f9a0'), 'r3f9a0c21');
  assert.equal(resolveRuleId(l, '77aa'), 'r77aa0000', 'the leading r may be left out');
  assert.throws(() => resolveRuleId(l, 'r3f9'), /ambiguous: r3f9a0c21, r3f9b1111, r3f9a/);
  assert.throws(() => resolveRuleId(l, 'r9'), /No rule r9/);
  const p = shop();
  const f = nsit(p.root, ['forget', 'r7000', '--reason', 'gone'], { NSIT_DATA_DIR: p.data });
  assert.equal(f.status, 0, f.out);
  assert.match(f.out, /Forgot \[r70000000\]/);
  const add = nsit(p.root, ['add', '--json', JSON.stringify({ text: 'Keep functions tiny', replaces: ['r30'] })], { NSIT_DATA_DIR: p.data });
  assert.equal(add.status, 0, add.out);
  assert.match(add.out, /Replaced \[r30000000\]/);
});

test('events: violations, expiry and revisits are add-only files; counts and states are worked out from them', () => {
  const p = shop();
  const before = read(p.root, LEDGER_REL);
  const l = loadLedger(p.root);
  recordViolation(l, { ruleId: 'r30000000', date: '2026-12-01', checkpoint: 'commit', where: 'src/a.js:3' });
  recordViolation(l, { ruleId: 'r30000000', date: '2026-12-02', checkpoint: 'push', where: 'src/b.js:1' });
  expireRule(l, 'r70000000', { reason: 'path gone' });
  const saved = saveLedger(p.root, l);
  assert.equal(saved.ledger, false, 'the ledger file is not rewritten');
  assert.equal(read(p.root, LEDGER_REL), before);
  assert.equal(saved.events.length, 3);
  assert.equal(violationCounts(p.root).get('r30000000'), 2, 'counted from the file names alone');
  const again = loadLedger(p.root);
  const [a, b] = ['r30000000', 'r70000000'].map((id) => again.rules.find((r) => r.id === id));
  assert.equal(a.violations, 2);
  assert.equal(b.status, 'expired');
  assert.equal(storedRule(b).status, 'active', 'stored as it was: the event says it expired');
  assert.equal(readEvents(p.root).length, 3);
  // Two branches each adding an event never conflict: different files.
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'events');
  git(p.root, 'checkout', '-qb', 'x');
  const lx = loadLedger(p.root);
  recordViolation(lx, { ruleId: 'r30000000', date: '2026-12-03', checkpoint: 'commit', where: 'x' });
  saveLedger(p.root, lx);
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'x');
  git(p.root, 'checkout', '-q', 'main');
  const lm = loadLedger(p.root);
  recordViolation(lm, { ruleId: 'r30000000', date: '2026-12-03', checkpoint: 'commit', where: 'x' });
  saveLedger(p.root, lm);
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'm');
  assert.equal(gitTry(p.root, 'merge', '-q', '--no-edit', 'x').status, 0);
  assert.equal(loadLedger(p.root).rules.find((r) => r.id === 'r30000000').violations, 4);
});

// ---- Conversion and the version guard (P12) ---------------------------------------------------------------

const V1 = {
  version: 1,
  rules: [
    {
      id: 'rbe54', text: 'Use the logger in src', why: '', scope: { paths: ['src/**'] }, strength: 'remind', expiry: null,
      check: { kind: 'forbid-pattern', pattern: 'console\\.log\\(' },
      origin: { role: 'user', via: 'remember', date: '2026-12-01', branch: 'main', commit: 'abc1234', ticket: null },
      status: 'active', violations: 2,
      history: [{ date: '2026-12-01', event: 'created' }, { date: '2026-12-05', event: 'violated', checkpoint: 'commit', where: 'src/a.js:2' }],
      anchors: [{ kind: 'glob', value: 'src/**' }],
    },
    {
      id: 'r4fc8', text: 'Leave src/legacy alone', why: '', scope: { paths: [] }, strength: 'remind',
      expiry: { kind: 'branch-merged', branch: 'redesign' }, check: null,
      origin: { role: 'user', via: 'remember', date: '2026-12-01', branch: 'main', commit: 'abc1234', ticket: null },
      status: 'expired', violations: 0,
      history: [{ date: '2026-12-01', event: 'created' }, { date: '2026-12-09', event: 'expired', reason: 'expiry condition met: redesign is merged into main' }],
      anchors: [],
    },
  ],
};

test('conversion: at the first session start a format 1 ledger becomes format 2, once, with a one-line note', () => {
  const p = shop({ base: false });
  write(p.root, LEDGER_REL, JSON.stringify(V1, null, 2) + '\n');
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'v1 ledger');
  const ctx = onSessionStart({ session_id: 's1', cwd: p.root }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: p.root, NSIT_NO_MODEL: '1' }));
  assert.match(ctx, /converted .*ledger\.json to format 2 .* a one-time change to commit/);
  assert.ok(ctx.length / 4 < 60, `${Math.ceil(ctx.length / 4)} tokens`);
  const text = read(p.root, LEDGER_REL);
  assert.match(text, /^\{\n {2}"version": 2,/);
  const l = loadLedger(p.root);
  assert.deepEqual(l.rules.map((r) => r.id), ['r4fc8', 'rbe54'], 'the same ids, sorted');
  const logger = l.rules.find((r) => r.id === 'rbe54');
  assert.equal(logger.violations, 2, 'the stored count moved into events (one from history, one more)');
  assert.ok(!text.includes('"violations"') && !text.includes('"anchors"'));
  assert.equal(l.rules.find((r) => r.id === 'r4fc8').status, 'expired');
  assert.match(lineOf(p.root, 'r4fc8'), /"status":"active"/, 'expiry lives in an event now');
  const names = fs.readdirSync(path.join(p.root, '.claude/never-say-it-twice/events')).sort();
  assert.equal(names.length, 3);
  assert.deepEqual(loadAnchorCache(p.data, p.root).rbe54.anchors, [{ kind: 'glob', value: 'src/**' }], 'anchors moved to the cache');
  assert.match(read(p.root, '.claude/rules/never-say-it-twice/' + fs.readdirSync(path.join(p.root, '.claude/rules/never-say-it-twice'))[0]), /\[rbe54\]/);
  // Deterministic: a second branch converting the same ledger adds the very same files.
  assert.deepEqual(convertV1(V1).events.map((e) => e.file).sort(), names);
  // Once: the next start adds nothing and changes nothing.
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'converted');
  assert.equal(onSessionStart({ session_id: 's2', cwd: p.root }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: p.root, NSIT_NO_MODEL: '1' })), '');
  assert.equal(git(p.root, 'status', '--porcelain'), '');
});

test('a ledger newer than the plugin is left untouched: "update the plugin", everywhere', () => {
  const p = shop();
  const newer = read(p.root, LEDGER_REL).replace('"version": 2', '"version": 3');
  write(p.root, LEDGER_REL, newer);
  assert.throws(() => loadLedger(p.root), LedgerTooNewError);
  assert.throws(() => saveLedger(p.root, emptyLedger()), /newer than this never-say-it-twice plugin.*Update the plugin/);
  const ctx = onSessionStart({ session_id: 's1', cwd: p.root }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: p.root }));
  assert.match(ctx, /format 3, newer than this plugin understands\. Rules were not checked and nothing was changed\. .*update the never-say-it-twice plugin/);
  const viaShell = spawnSync(path.join(solution, 'hooks', 'session.sh'), [], {
    input: '{"session_id":"s9"}', encoding: 'utf8', cwd: p.root, env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }),
  });
  assert.match(viaShell.stdout, /update the never-say-it-twice plugin/, 'the shell fast path lets it through');
  const add = nsit(p.root, ['add', '--json', '{"text":"Use tabs"}'], { NSIT_DATA_DIR: p.data });
  assert.equal(add.status, 1);
  assert.match(add.out, /Update the plugin/);
  assert.equal(pretool(p.root, p.data, 'git commit -m x'), null, 'checkpoints fail open');
  const check = runCheck([], { root: p.root });
  assert.equal(check.code, 0);
  assert.match(check.err, /newer than this check script; update the plugin/);
  assert.equal(read(p.root, LEDGER_REL), newer, 'never rewritten');
});

// ---- Merging (P11) ----------------------------------------------------------------------------------------

test('two branches adding different rules merge cleanly with plain git: ledger and CLAUDE.md block', () => {
  const p = shop();
  git(p.root, 'checkout', '-qb', 'a');
  put(p.root, [{ id: 'r10000000', text: 'Use pnpm, never npm' }]);
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'checkout', '-qb', 'b');
  put(p.root, [{ id: 'r50000000', text: 'Write tests next to the code' }, { id: 'r90000000', text: 'Name files in kebab case', scope: { paths: ['src/**'] } }]);
  git(p.root, 'checkout', '-q', 'main');
  assert.equal(gitTry(p.root, 'merge', '-q', '--no-edit', 'a').status, 0);
  const m = gitTry(p.root, 'merge', '-q', '--no-edit', 'b');
  assert.equal(m.status, 0, m.stdout + m.stderr);
  const l = loadLedger(p.root);
  assert.deepEqual(l.rules.map((r) => r.id), ['r10000000', 'r30000000', 'r50000000', 'r70000000', 'r90000000']);
  assert.equal(read(p.root, LEDGER_REL), formatLedger(l), 'the merged file is exactly what the plugin would write');
  renderAll(p.root, l);
  assert.equal(git(p.root, 'status', '--porcelain'), '', 'the merged generated files are exactly the render of the merged ledger');
  assert.match(read(p.root, 'CLAUDE.md'), /Our own notes\./);
});

test('nsit resolve: two additions in the same place conflict in git; the hook merges them rule by rule and stages them', () => {
  const p = shop();
  git(p.root, 'checkout', '-qb', 'a');
  put(p.root, [{ id: 'r40000000', text: 'Use pnpm, never npm' }]);
  write(p.root, 'CLAUDE.md', read(p.root, 'CLAUDE.md').replace('# Shop\n', '# Shop\n\nRun the app with pnpm dev.\n'));
  git(p.root, 'commit', '-qam', 'notes');
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'checkout', '-qb', 'b');
  put(p.root, [{ id: 'r45000000', text: 'Write tests next to the code' }]);
  const m = gitTry(p.root, 'merge', '--no-edit', 'a');
  assert.notEqual(m.status, 0);
  assert.match(m.stdout, /CONFLICT \(content\): Merge conflict in \.claude\/never-say-it-twice\/ledger\.json/);
  // Claude Code's PostToolUseFailure for that Bash call.
  const hook = spawnSync(path.join(solution, 'hooks', 'posttool.sh'), ['fail'], {
    input: JSON.stringify({ session_id: 's1', cwd: p.root, tool_name: 'Bash', tool_input: { command: 'git merge a' }, error: `Exit code 1\n${m.stdout}` }),
    encoding: 'utf8', cwd: p.root, env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }),
  });
  assert.equal(hook.status, 0, hook.stderr);
  const out = JSON.parse(hook.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PostToolUseFailure');
  assert.match(out.additionalContext, /merged the rule files rule by rule and staged them/);
  assert.match(out.additionalContext, /No other conflicts: continue the merge/);
  assert.equal(git(p.root, 'diff', '--name-only', '--diff-filter=U'), '');
  const claude = read(p.root, 'CLAUDE.md');
  assert.match(claude, /Run the app with pnpm dev\./, "the user's own text, merged normally");
  assert.match(claude, /Use pnpm, never npm \[r40000000\]\n- Write tests next to the code \[r45000000\]/);
  assert.ok(!/<<<<<<<|>>>>>>>/.test(claude + read(p.root, LEDGER_REL)));
  assert.equal(git(p.root, 'commit', '-q', '--no-edit') === '', true);
  assert.deepEqual(rulesIn(p.root).map((r) => r.id), ['r30000000', 'r40000000', 'r45000000', 'r70000000']);
  renderAll(p.root, loadLedger(p.root));
  assert.equal(git(p.root, 'status', '--porcelain'), '');
});

test('nsit resolve: the same rule changed differently on both sides is shown, not guessed; --ours / --theirs settles it', () => {
  const p = shop();
  git(p.root, 'checkout', '-qb', 'a');
  assert.equal(nsit(p.root, ['forget', 'r30000000', '--reason', 'too vague'], { NSIT_DATA_DIR: p.data }).status, 0);
  git(p.root, 'commit', '-qam', 'forget');
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'checkout', '-qb', 'b');
  assert.equal(nsit(p.root, ['add', '--json', '{"text":"Keep functions under 40 lines","replaces":["r30"]}'], { NSIT_DATA_DIR: p.data }).status, 0);
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'replace');
  assert.notEqual(gitTry(p.root, 'merge', '--no-edit', 'a').status, 0);
  const before = read(p.root, LEDGER_REL);
  const r = nsit(p.root, ['resolve'], { NSIT_DATA_DIR: p.data });
  assert.equal(r.status, 1);
  assert.match(r.out, /1 rule\(s\) were changed differently on both sides\. Nothing was written/);
  assert.match(r.out, /r30000000: ours: \[replaced\] Keep functions small \| theirs: \[retired\] Keep functions small/);
  assert.match(r.out, /nsit resolve --ours r30000000/);
  assert.equal(read(p.root, LEDGER_REL), before);
  const ok = nsit(p.root, ['resolve', '--ours', 'r30000000'], { NSIT_DATA_DIR: p.data });
  assert.equal(ok.status, 0, ok.out);
  assert.equal(git(p.root, 'diff', '--name-only', '--diff-filter=U'), '');
  const l = loadLedger(p.root);
  assert.equal(l.rules.find((x) => x.id === 'r30000000').status, 'replaced');
  assert.ok(l.rules.some((x) => x.text === 'Keep functions under 40 lines' && x.status === 'active'));
});

test("nsit resolve: the user's own CLAUDE.md lines conflicting too keep their markers, unstaged; the block is fresh", () => {
  const p = shop();
  git(p.root, 'checkout', '-qb', 'a');
  put(p.root, [{ id: 'r40000000', text: 'Use pnpm' }]);
  write(p.root, 'CLAUDE.md', read(p.root, 'CLAUDE.md').replace('Our own notes.', 'Our notes, version A.'));
  git(p.root, 'commit', '-qam', 'a');
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'checkout', '-qb', 'b');
  put(p.root, [{ id: 'r45000000', text: 'Use tabs' }]);
  write(p.root, 'CLAUDE.md', read(p.root, 'CLAUDE.md').replace('Our own notes.', 'Our notes, version B.'));
  git(p.root, 'commit', '-qam', 'b');
  assert.notEqual(gitTry(p.root, 'merge', '--no-edit', 'a').status, 0);
  const r = resolveMerge(p.root);
  assert.equal(r.ledger, 'merged');
  assert.equal(r.claudeMd, 'conflict');
  const claude = read(p.root, 'CLAUDE.md');
  assert.match(claude, /<<<<<<< ours\nOur notes, version B\.\n=======\nOur notes, version A\.\n>>>>>>> theirs/);
  assert.match(claude, /- Use pnpm \[r40000000\]\n- Use tabs \[r45000000\]/);
  assert.deepEqual(git(p.root, 'diff', '--name-only', '--diff-filter=U').split('\n'), ['CLAUDE.md'], 'only the user text is left');
});

test('nsit resolve: one side still format 1 (converted on the other) merges the same way', () => {
  const ours = ledgerOfText(JSON.stringify(V1));
  const conv = convertV1(V1).ledger;
  const theirsRules = new Map(conv.rules.map((r) => [r.id, storedRule(r)]));
  const extra = { ...storedRule(conv.rules[0]), id: 'r99999999', text: 'New on theirs' };
  theirsRules.set(extra.id, extra);
  const m = mergeRules(ours.rules, ours.rules, theirsRules);
  assert.equal(m.conflicts.length, 0);
  assert.deepEqual([...m.rules.keys()].sort(), ['r4fc8', 'r99999999', 'rbe54']);
  assert.equal(ours.events.length, 3, 'the format 1 side brings its counts as events');
});

test('the merge driver: the same merge as nsit resolve; installed only through export-checks --merge-driver', () => {
  // Parity with lib/resolve.mjs on the same lines.
  const mk = (id, text, status = 'active') => storedRule({ id, text, why: '', scope: { paths: [] }, strength: 'remind', expiry: null, check: null, origin: { role: 'user' }, status, history: [] });
  const base = new Map([['r1', mk('r1', 'a')], ['r2', mk('r2', 'b')]]);
  const ours = new Map([['r1', mk('r1', 'a', 'retired')], ['r2', mk('r2', 'b')], ['r3', mk('r3', 'c')]]);
  const theirs = new Map([['r2', mk('r2', 'b2')], ['r1', mk('r1', 'a')], ['r4', mk('r4', 'd')]]);
  const lib = mergeRules(base, ours, theirs);
  const toLines = (m) => new Map([...m].map(([k, v]) => [k, ruleText(v)]));
  const drv = driver.mergeLines(toLines(base), toLines(ours), toLines(theirs));
  assert.deepEqual([...drv.lines], [...toLines(lib.rules)]);
  assert.equal(driver.formatLines(drv.lines), formatLedger({ rules: [...lib.rules.values()] }));
  const both = driver.mergeLines(toLines(base), toLines(ours), new Map([...toLines(theirs), ['r1', ruleText(mk('r1', 'a2'))]]));
  assert.deepEqual(both.conflicts, ['r1']);
  const src = fs.readFileSync(path.join(solution, 'export', 'merge-ledger.mjs'), 'utf8');
  assert.ok([...src.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].every((m) => m[1].startsWith('node:')), 'node: imports only');

  const p = shop();
  const preview = nsit(p.root, ['export-checks', '--merge-driver'], { NSIT_DATA_DIR: p.data });
  assert.match(preview.out, /merge-ledger\.mjs: new \(merge driver/);
  assert.ok(!fs.existsSync(path.join(p.root, '.gitattributes')), 'the preview writes nothing');
  const apply = nsit(p.root, ['export-checks', '--merge-driver', '--apply'], { NSIT_DATA_DIR: p.data });
  assert.equal(apply.status, 0, apply.out);
  assert.match(read(p.root, '.gitattributes'), /^\.claude\/never-say-it-twice\/ledger\.json merge=never-say-it-twice$/m);
  assert.equal(git(p.root, 'config', 'merge.never-say-it-twice.driver'), 'node .claude/never-say-it-twice/merge-ledger.mjs %O %A %B');
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'driver');
  git(p.root, 'checkout', '-qb', 'a');
  put(p.root, [{ id: 'r40000000', text: 'Use pnpm' }]);
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'checkout', '-qb', 'b');
  put(p.root, [{ id: 'r45000000', text: 'Use tabs' }]);
  const m = gitTry(p.root, 'merge', '--no-edit', 'a');
  assert.doesNotMatch(m.stdout, /Merge conflict in \.claude\/never-say-it-twice\/ledger\.json/, 'the driver merged the ledger');
  assert.deepEqual(git(p.root, 'diff', '--name-only', '--diff-filter=U').split('\n'), ['CLAUDE.md'], 'only the generated block is left');
  assert.equal(resolveMerge(p.root).claudeMd, 'merged');
  assert.equal(git(p.root, 'diff', '--name-only', '--diff-filter=U'), '');
});

// ---- Other pending branches (P8, P9, P10) ------------------------------------------------------------------

test('candidates by script: overlapping scope and nearly the same wording; other scopes never compared', () => {
  assert.ok(sameWording('Use pnpm, never npm.', 'use pnpm; never NPM'));
  assert.ok(similarWording('Use fetch for HTTP calls; never axios', 'Use axios for HTTP calls'));
  assert.ok(similarWording('Always use pnpm', 'Never use pnpm, use npm'));
  assert.ok(!similarWording('Use pnpm, never npm', 'Use the logger in src, never console.log'));
  assert.ok(!similarWording('Run tests with vitest', 'Write tests next to the source file'));
  assert.ok(globsOverlap('src/**', 'src/api/**'));
  assert.ok(globsOverlap('src/api/http.js', 'src/**'));
  assert.ok(!globsOverlap('src/api/**', 'src/ui/**'));
  assert.ok(!globsOverlap('**/*.ts', '**/*.css'));
  const r = (id, text, paths = []) => ({ id, text, scope: { paths } });
  assert.ok(scopesOverlap(r('a', 'x'), r('b', 'y', ['src/**'])));
  const pairs = candidatePairs([r('rm', 'Use axios for HTTP', ['src/api/**'])], [r('rt', 'Never use axios for HTTP', ['src/ui/**']), r('ru', 'Never use axios for HTTP', ['src/**'])]);
  assert.deepEqual(pairs.map((x) => x.theirs.id), ['ru'], 'src/ui and src/api are never compared');
  assert.deepEqual(parseVerdicts('[{"pair":1,"verdict":"contradiction","reason":"x"},{"pair":9,"verdict":"same"},{"pair":2,"verdict":"maybe"}]', 2).get(0).verdict, 'contradiction');
  assert.equal(parseVerdicts('garbled', 2).size, 0);
});

test('finding pending work: local branches, other worktrees and origin/* branches; cached by tip; no network at session start', () => {
  const p = shop();
  const a = worktree(p, 'feat/a');
  put(a, [{ text: 'Use pnpm, never npm' }]);
  git(p.root, 'checkout', '-qb', 'feat/remote');
  put(p.root, [{ text: 'Name branches after the ticket' }]);
  git(p.root, 'push', '-q', 'origin', 'feat/remote');
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'branch', '-qD', 'feat/remote'); // only origin/feat/remote is left
  git(p.root, 'checkout', '-qb', 'feat/me');
  put(p.root, [{ text: 'Keep the README short' }]);
  const s = scanBranches(p.root, { dir: p.data });
  assert.equal(s.defaultName, 'main');
  assert.deepEqual(s.mine.changes.added.map((r) => r.text), ['Keep the README short']);
  assert.deepEqual(s.sources.map((x) => x.name).sort(), ['feat/a', 'origin/feat/remote']);
  assert.ok(fs.existsSync(path.join(p.data, 'branch-scan')), 'cached by tip');
  const again = scanBranches(p.root, { dir: p.data });
  assert.deepEqual(again.sources.map((x) => x.name).sort(), ['feat/a', 'origin/feat/remote']);
  // Merged branches drop out.
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'merge', '-q', '--no-edit', 'feat/a');
  git(p.root, 'push', '-q', 'origin', 'main');
  git(p.root, 'checkout', '-q', 'feat/me');
  assert.deepEqual(scanBranches(p.root, { dir: p.data }).sources.map((x) => x.name).sort(), ['main', 'origin/feat/remote'], 'main gained a rule since this branch left it');
});

test('duplicate at push: the same rule on another pending branch is noted once; "use theirs" copies it byte for byte; both merge as one rule', () => {
  const p = shop();
  const a = worktree(p, 'feat/a');
  const b = worktree(p, 'feat/b');
  put(a, [{ text: 'Use pnpm, never npm', why: 'one lockfile' }]);
  git(a, 'push', '-q', '-u', 'origin', 'feat/a');
  put(b, [{ text: 'use pnpm; never npm', why: 'one lockfile' }]);
  const theirsId = rulesIn(a).find((r) => r.text.startsWith('Use pnpm')).id;
  const fake = fakeClaude('[]');
  const out = pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin });
  assert.equal(out.permissionDecision, undefined, 'a duplicate never blocks');
  assert.match(out.additionalContext, new RegExp(`is the same as ${theirsId} on (origin/)?feat/a\\. It waits in the batch as b1`));
  assert.match(out.additionalContext, /use theirs \(default: both PRs then add the identical entry\)/);
  assert.equal(fake.calls(), 0, 'the same wording needs no model: ' + (fake.calls() ? fake.request() : ''));
  assert.ok(out.additionalContext.length / 4 < 150, `${Math.ceil(out.additionalContext.length / 4)} tokens`);
  assert.equal(pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin }), null, 'noted once');

  // A new session in that worktree (resume, or the next day) keeps the item; its offer lists it.
  const ctx = onSessionStart({ session_id: 's9', cwd: b }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: b, NSIT_NO_MODEL: '1' }));
  assert.match(ctx, /\[b1\]/);
  assert.equal(loadPending(p.data, b).branches.length, 1, 'session start keeps items a model judged at push');
  const approve = nsit(b, ['pending', 'approve', 'b1'], { NSIT_DATA_DIR: p.data });
  assert.equal(approve.status, 0, approve.out);
  assert.match(approve.out, /Using .*feat\/a's entry \[/);
  assert.equal(lineOf(b, theirsId), lineOf(a, theirsId), 'their entry, byte for byte');
  assert.equal(rulesIn(b).filter((r) => /pnpm/i.test(r.text)).length, 1);
  git(b, 'add', '-A');
  git(b, 'commit', '-qm', 'use theirs');
  // Both PRs merge, in either order, with no conflict and one rule.
  git(p.root, 'merge', '-q', '--no-edit', 'feat/a');
  const m = gitTry(p.root, 'merge', '--no-edit', 'feat/b');
  assert.equal(m.status, 0, m.stdout);
  assert.equal(rulesIn(p.root).filter((r) => /pnpm/i.test(r.text)).length, 1);
  assert.equal((read(p.root, 'CLAUDE.md').match(/pnpm/gi) || []).length, 1, 'one line in the block');
});

test('contradiction at push: judged by the model, blocks the push with both rules and the four choices; drop mine unblocks', () => {
  const p = shop();
  const a = worktree(p, 'feat/a');
  const b = worktree(p, 'feat/b');
  put(a, [{ text: 'Use axios for HTTP calls' }]);
  put(b, [{ text: 'Use fetch for HTTP calls; never axios', why: 'bundle size' }]);
  const fake = fakeClaude(JSON.stringify([{ pair: 1, verdict: 'contradiction', reason: 'one requires axios, the other bans it', merged: '' }]));
  const out = pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin });
  assert.equal(out.permissionDecision, 'deny');
  const why = out.permissionDecisionReason;
  assert.match(why, /blocked this push: a rule this branch adds contradicts one another pending branch adds/);
  assert.match(why, /yours \[r[0-9a-f]{8}\] "Use fetch for HTTP calls; never axios"/);
  assert.match(why, /vs \[r[0-9a-f]{8}\] "Use axios for HTTP calls" on feat\/a \(one requires axios, the other bans it\)/);
  assert.match(why, /nsit pending theirs b1.*nsit pending merge b1 --text.*nsit pending both b1.*nsit pending drop b1/);
  assert.match(fake.request(), /A \(this branch; applies to whole project\): Use fetch for HTTP calls; never axios \(why: bundle size\)/);
  assert.equal(fake.calls(), 1);
  assert.equal(pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin }).permissionDecision, 'deny', 'still blocked; the verdict is cached');
  assert.equal(fake.calls(), 1);
  assert.equal(nsit(b, ['pending', 'discard', 'b1'], { NSIT_DATA_DIR: p.data }).status, 0);
  assert.equal(pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin }).permissionDecision, 'deny', "Don't do anything never unblocks a contradiction");
  const drop = nsit(b, ['pending', 'drop', 'b1'], { NSIT_DATA_DIR: p.data });
  assert.equal(drop.status, 0, drop.out);
  assert.ok(!rulesIn(b).some((r) => /fetch/.test(r.text)));
  git(b, 'commit', '-qam', 'drop');
  assert.equal(pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin }), null);
});

test('the other choices: merge into one wording (noted in the PR summary), keep both (never asked again)', () => {
  const p = shop();
  const a = worktree(p, 'feat/a');
  const b = worktree(p, 'feat/b');
  put(a, [{ text: 'Use pnpm for installs', scope: { paths: ['src/**'] } }]);
  put(b, [{ text: 'Always use pnpm, never npm' }]);
  const fake = fakeClaude(JSON.stringify([{ pair: 1, verdict: 'narrower', reason: 'theirs covers installs only', merged: 'Use pnpm for every package command, never npm' }]));
  const out = pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: fake.bin });
  assert.match(out.additionalContext, /overlaps r[0-9a-f]{8} on feat\/a\. It waits in the batch as b1/);
  assert.match(nsit(b, ['pending', 'list'], { NSIT_DATA_DIR: p.data }).out, /merge \("Use pnpm for every package command, never npm"\)/);
  const mine = rulesIn(b).find((r) => /pnpm/.test(r.text)).id;
  const m = nsit(b, ['pending', 'merge', 'b1'], { NSIT_DATA_DIR: p.data });
  assert.equal(m.status, 0, m.out);
  const merged = rulesIn(b).find((r) => r.id === mine);
  assert.equal(merged.text, 'Use pnpm for every package command, never npm');
  assert.deepEqual(merged.scope.paths, [], 'the wider scope');
  const summary = nsit(b, ['pr-summary'], { NSIT_DATA_DIR: p.data }).out;
  assert.match(summary, new RegExp(`\`${mine}\` merges \`r[0-9a-f]{8}\` from \`feat/a\` into one wording\\. \`feat/a\`: use this branch's entry`));
  // The merged wording settles the pair: the next push is neither blocked nor asked again, even by a model that
  // would still call the two rules different.
  git(b, 'commit', '-qam', 'merged wording');
  const strict = fakeClaude(JSON.stringify([{ pair: 1, verdict: 'contradiction', reason: 'still differs' }]));
  assert.equal(pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: strict.bin }), null);
  assert.equal(strict.calls(), 0);
  assert.equal(loadPending(p.data, b).branches.length, 0);
  assert.doesNotMatch(nsit(b, ['pr-summary'], { NSIT_DATA_DIR: p.data }).out, /Open:/);

  const c = worktree(p, 'feat/c');
  put(c, [{ text: 'Always use pnpm, never npm' }]);
  pretool(c, p.data, 'git push -u origin feat/c', { NSIT_CLAUDE_BIN: fake.bin });
  const list = loadPending(p.data, c).branches;
  assert.ok(list.length >= 1);
  const id = list.find((i) => /feat\/a$/.test(i.branch)).id;
  assert.equal(nsit(c, ['pending', 'both', id], { NSIT_DATA_DIR: p.data }).status, 0);
  pretool(c, p.data, 'git push -u origin feat/c', { NSIT_CLAUDE_BIN: fake.bin });
  assert.ok(!loadPending(p.data, c).branches.some((i) => /feat\/a$/.test(i.branch)), 'keep both: never asked again');
});

test('pr-summary: what the branch adds, changes and retires; asked for once at gh pr create, then allowed', () => {
  const p = shop();
  const b = worktree(p, 'feat/b');
  put(b, [{ text: 'Use pnpm, never npm', why: 'one lockfile' }]);
  assert.equal(nsit(b, ['forget', 'r7000'], { NSIT_DATA_DIR: p.data }).status, 0);
  git(b, 'commit', '-qam', 'forget');
  const s = prSummary(b, { dir: p.data });
  assert.match(s, new RegExp(`^## ${PR_SUMMARY_TITLE.replace(/[()]/g, '\\$&')}`));
  assert.match(s, /This branch adds 1 rule, changes 0 and retires 1\./);
  assert.match(s, /- \*\*Added\*\* `r[0-9a-f]{8}` \(whole project\): Use pnpm, never npm _Why: one lockfile_/);
  assert.match(s, /- \*\*Retired\*\* `r70000000` \(retired\): Export one thing per file in src/);
  const deny = pretool(b, p.data, 'gh pr create --title "pnpm" --body "Switch to pnpm"', { NSIT_NO_FETCH: '1' });
  assert.equal(deny.permissionDecision, 'deny');
  assert.match(deny.permissionDecisionReason, /Put this section in the PR description \(--body\), then run `gh pr create` again:/);
  assert.match(deny.permissionDecisionReason, /\*\*Added\*\*/);
  assert.equal(pretool(b, p.data, 'gh pr create --title "pnpm" --body "Switch to pnpm"', { NSIT_NO_FETCH: '1' }), null, 'asked once');
  const withBody = path.join(tmp('nsit-body-'), 'body.md');
  fs.writeFileSync(withBody, `Switch\n\n${s}`);
  const c = worktree(p, 'feat/c');
  put(c, [{ text: 'Use tabs' }]);
  assert.equal(pretool(c, p.data, `gh pr create --title t --body-file ${withBody}`, { NSIT_NO_FETCH: '1' }), null, 'a body that has it goes through');
  assert.match(nsit(p.root, ['pr-summary'], { NSIT_DATA_DIR: p.data }).out, /adds, changes or retires no project rule/);
  assert.equal(pretool(p.root, p.data, 'gh pr create --title x --body y', { NSIT_NO_FETCH: '1' }), null, 'no rule change: nothing asked');
});

test('after a merge: rules from different branches that contradict go to the batch as keep A / keep B / merge', () => {
  const p = shop();
  git(p.root, 'checkout', '-qb', 'a');
  put(p.root, [{ id: 'r10000000', text: 'Use axios for HTTP calls' }]);
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'checkout', '-qb', 'b');
  put(p.root, [{ id: 'r50000000', text: 'Use fetch for HTTP calls; never axios' }]);
  git(p.root, 'checkout', '-q', 'main');
  git(p.root, 'merge', '-q', '--no-edit', 'a');
  git(p.root, 'merge', '-q', '--no-edit', 'b');
  const l = loadLedger(p.root);
  assert.deepEqual(mergedPairs(l).map((x) => `${x.a.id}-${x.b.id}`), ['r10000000-r50000000'], 'only pairs from different branches');
  let spawned = 0;
  const ctx = onSessionStart({ session_id: 's1', cwd: p.root }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: p.root }), { spawnJudge: () => spawned++ });
  assert.equal(ctx, '', 'session start waits for nothing');
  assert.equal(spawned, 1, 'the model is asked in the background');
  onSessionStart({ session_id: 's2', cwd: p.root }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: p.root }), { spawnJudge: () => spawned++ });
  assert.equal(spawned, 1, 'not asked twice while it runs');
  const fake = fakeClaude(JSON.stringify([{ pair: 1, verdict: 'contradiction', reason: 'axios required vs banned' }]));
  const added = judgeMergedPairs(p.root, p.data, { env: env({ NSIT_CLAUDE_BIN: fake.bin }) });
  assert.equal(added.length, 1);
  assert.equal(added[0].id, 'c1');
  const list = nsit(p.root, ['pending', 'list'], { NSIT_DATA_DIR: p.data }).out;
  assert.match(list, /\[c1\] \[r10000000\] "Use axios for HTTP calls" contradicts \[r50000000\]/);
  assert.match(list, /keep c1 r10000000 \| keep c1 r50000000 \| merge --text "…" \| both/);
  assert.match(nsit(p.root, ['pending', 'approve', 'c1'], { NSIT_DATA_DIR: p.data }).out, /Not changed \[c1\]: choose/);
  const keep = nsit(p.root, ['pending', 'keep', 'c1', 'r50'], { NSIT_DATA_DIR: p.data });
  assert.equal(keep.status, 0, keep.out);
  assert.match(keep.out, /Kept \[r50000000\]; retired \[r10000000\]/);
  assert.equal(rulesIn(p.root).find((r) => r.id === 'r10000000').status, 'retired');
  assert.equal(judgeMergedPairs(p.root, p.data, { env: env({ NSIT_CLAUDE_BIN: fake.bin }) }).length, 0, 'judged once');
});

test('session start: a word-for-word duplicate on a local branch is caught without a model or network', () => {
  const p = shop();
  const a = worktree(p, 'feat/a');
  const b = worktree(p, 'feat/b');
  put(a, [{ text: 'Use pnpm, never npm' }]);
  put(b, [{ text: 'Use pnpm, never npm' }]);
  git(p.root, 'remote', 'set-url', 'origin', '/nonexistent/remote'); // any fetch would fail
  const ctx = onSessionStart({ session_id: 's1', cwd: b }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: b, NSIT_CLAUDE_BIN: '/nonexistent/claude' }));
  assert.match(ctx, /Rules another branch also adds: use theirs/);
  assert.match(ctx, /same as r[0-9a-f]{8} on feat\/a \[b1\]/);
  assert.ok(ctx.length / 4 <= 300);
});

test('fails open: no default branch, no origin, a failing or garbled model, nested: pushes go through', () => {
  const lone = tmp('nsit-lone-');
  git(lone, 'init', '-q', '-b', 'trunk');
  git(lone, 'commit', '-q', '--allow-empty', '-m', 'init');
  put(lone, [{ text: 'Use pnpm' }]);
  assert.equal(scanBranches(lone, {}), null, 'no main, master or origin/HEAD');
  assert.equal(checkBranches(lone, {}).contradictions.length, 0);
  const notGit = tmp('nsit-nogit-');
  assert.equal(scanBranches(notGit, {}), null);

  const p = shop();
  const a = worktree(p, 'feat/a');
  const b = worktree(p, 'feat/b');
  put(a, [{ text: 'Use axios for HTTP calls' }]);
  put(b, [{ text: 'Use fetch for HTTP calls; never axios' }]);
  for (const bin of ['/nonexistent/claude', fakeClaude('', { fail: true }).bin, fakeClaude('not json').bin]) {
    assert.equal(pretool(b, p.data, 'git push -u origin feat/b', { NSIT_CLAUDE_BIN: bin }), null, bin);
  }
  const fake = fakeClaude(JSON.stringify([{ pair: 1, verdict: 'contradiction' }]));
  assert.equal(pretool(b, p.data, 'git push', { NSIT_CLAUDE_BIN: fake.bin, [NESTED_ENV]: '1' }), null, 'nested');
  assert.equal(pretool(b, p.data, 'git push', { NSIT_CLAUDE_BIN: fake.bin, NSIT_NO_BRANCHES: '1' }), null, 'switched off');
  git(p.root, 'remote', 'remove', 'origin');
  assert.equal(pretool(b, p.data, 'git push', { NSIT_CLAUDE_BIN: fake.bin }).permissionDecision, 'deny', 'no origin: local refs still compared');
});
