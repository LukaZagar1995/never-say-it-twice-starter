// Slice 5: lessons from failed commands and bug fixes (design D18), unit and end to end through the hooks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  intentOf, mainCommand, ignoreReason, isTypoFix, isSameJobFixed, errorLines, onFailure, onSuccess, loadFailures,
  isFixCommitSubject, isFixBranch, isBugReport, scopeForFiles, suggestCommandCheck, commandCheckHolds,
  patternCheckHolds, REPEAT_AFTER, normCommand, mainSegment, softFailure,
} from '../lib/lessons.mjs';
import { takeTurn, loadPending, rewakeMessage, pendingContext } from '../lib/pending.mjs';
import { commandDir } from '../lib/checks.mjs';
import { loadLedger } from '../lib/ledger.mjs';
import { NESTED_ENV } from '../lib/model.mjs';

const solution = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hook = (name) => path.join(solution, 'hooks', name);
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function env(extra = {}) {
  const e = { ...process.env, ...GIT_ID, ...extra };
  for (const k of ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'NSIT_PROJECT_DIR', NESTED_ENV, 'NSIT_DATA_DIR', 'NSIT_CLAUDE_BIN', 'NSIT_ROOT']) {
    if (!(k in extra)) delete e[k];
  }
  return e;
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (root, file, content) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};

/** A git project with one commit, and a data folder for the plugin. */
function project(branch = 'main') {
  const root = tmp('nsit-ls-');
  git(root, 'init', '-q', '-b', branch);
  write(root, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node test.js' } }));
  write(root, 'src/auth/token.js', 'export function retry(req) {\n  return send(req);\n}\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  return { root, data: tmp('nsit-data-') };
}

/** A stand-in for `claude`: records the request and the nesting guard, prints a canned answer (or fails). */
function fakeClaude(answer, { fail = false } = {}) {
  const dir = tmp('nsit-fake-');
  const req = path.join(dir, 'request.txt');
  const log = path.join(dir, 'nested.txt');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(out, JSON.stringify({ type: 'result', is_error: false, result: answer }));
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\ncat >> '${req}'\nprintf '%s' "$${NESTED_ENV}" >> '${log}'\n${fail ? 'exit 1' : `cat '${out}'`}\n`);
  fs.chmodSync(path.join(dir, 'claude'), 0o755);
  return { bin: path.join(dir, 'claude'), request: () => (fs.existsSync(req) ? fs.readFileSync(req, 'utf8') : ''), calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0), nested: () => fs.readFileSync(log, 'utf8') };
}

/** A PATH whose `node` records every call, so a test can see whether a shell fast path started Node. */
function countingNode() {
  const dir = tmp('nsit-bin-');
  const log = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\necho x >> '${log}'\nexec '${process.execPath}' "$@"\n`);
  fs.chmodSync(path.join(dir, 'node'), 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0) };
}

/** Runs hooks/posttool.sh as Claude Code would. Returns { status, stdout }. */
function post(p, mode, command, { sid = 's1', error = 'Exit code 1\nboom', interrupt = false, extra = {}, cwd = p.root, stdout = 'ok' } = {}) {
  const input = mode === 'fail'
    ? { session_id: sid, cwd, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command, description: 'x' }, error, is_interrupt: interrupt }
    : { session_id: sid, cwd, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command, description: 'x' }, tool_response: { stdout, stderr: '' } };
  const r = spawnSync(hook('posttool.sh'), [mode], { input: JSON.stringify(input), encoding: 'utf8', cwd: p.root, env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root, ...extra }) });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const stop = (p, fake, sid = 's1', extra = {}) =>
  spawnSync(hook('stop.sh'), { input: JSON.stringify({ session_id: sid, cwd: p.root, last_assistant_message: 'Done.' }), encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_CLAUDE_BIN: fake.bin, ...extra }) });
const nsit = (p, ...args) => spawnSync(path.join(solution, 'bin', 'nsit'), args, { cwd: p.root, encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: p.data }) });
const pretool = (p, command, cwd = p.root) => {
  const r = spawnSync(hook('pretool.sh'), ['bash'], {
    input: JSON.stringify({ session_id: 'n1', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8', cwd, env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }),
  });
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
};
// A fake key, built at run time so no scanner mistakes this file for one holding a secret.
const FAKE_KEY = 'sk-' + 'ant-' + 'api03-abcdefghijklmnopqrstuvwxyz0123';
const NPM_ERR = 'Exit code 1\n> x@1.0.0 test\nERR_PNPM_ONLY: this project uses pnpm (pnpm-lock.yaml); npm is not supported';

// ---- Reading commands -----------------------------------------------------------------------------------

test('intent: the same job under another tool, with flags, env and setup left out', () => {
  assert.equal(intentOf('npm test'), 'pkg test');
  assert.equal(intentOf('pnpm test -- --watch=false'), 'pkg test');
  assert.equal(intentOf('cd web && yarn run build'), 'pkg build');
  assert.equal(intentOf('NODE_OPTIONS=--max-old-space-size=4096 npm run build'), 'pkg build');
  assert.equal(intentOf('python manage.py migrate'), 'python manage.py migrate');
  assert.equal(intentOf('python3 -m pytest tests'), 'python -m pytest tests');
  assert.equal(intentOf('source .venv/bin/activate && pytest -q | tee out.log'), 'pytest');
  assert.equal(intentOf('npx tsc --noEmit'), intentOf('pnpm exec tsc --noEmit'));
  assert.deepEqual(mainCommand('export CI=1; sudo -E make test'), ['make', 'test']);
});

test('pairing: failed then worked for the same job is a lesson; retries, typos and bypasses are not', () => {
  assert.ok(isSameJobFixed('npm test', 'pnpm test'));
  assert.ok(isSameJobFixed('python manage.py migrate', 'python3 manage.py migrate'));
  assert.ok(isSameJobFixed('npm run build', 'NODE_OPTIONS=--max-old-space-size=4096 npm run build'), 'env setup');
  assert.ok(isSameJobFixed('pytest', 'pytest -p no:cacheprovider'), 'a missing flag');
  assert.ok(!isSameJobFixed('npm test', 'npm  test'), 'a plain retry (flaky)');
  assert.ok(!isSameJobFixed('npm test', 'npm run lint'), 'another job');
  assert.ok(!isSameJobFixed('pnpm test', 'pnpm test src/only.test.js'), 'a narrower run is another job');
  assert.ok(!isSameJobFixed('python -m pytest', 'python3 -m flake8'), 'another module');
  assert.ok(isSameJobFixed('pytest -q tests', 'pytest tests'), 'a flag dropped');
  assert.ok(isTypoFix('jest --watchAll=flase', 'jest --watchAll=false'));
  assert.ok(!isSameJobFixed('jest --watchAll=flase', 'jest --watchAll=false'), 'a typo');
  assert.ok(!isTypoFix('python x.py', 'python3 x.py'), 'another program is not a typo');
  assert.ok(!isSameJobFixed('git commit -m x', 'git commit --no-verify -m x'), 'a bypass is never a lesson');
});

test('commands: redirections, viewer pipes and a cd to an absolute path are not part of the command', () => {
  assert.equal(normCommand('cd /tmp/x && npm test 2>&1 | tail -40'), 'npm test');
  assert.equal(normCommand('npm test > out.log 2>/dev/null'), 'npm test');
  assert.equal(normCommand('NODE_OPTIONS=--x npm run build'), 'NODE_OPTIONS=--x npm run build', 'env setup stays');
  assert.equal(mainSegment('ls -la && cat package.json; npm test 2>&1 | tail -40'), 'npm test');
  assert.equal(mainSegment('cd web && NODE_ENV=test pnpm test'), 'NODE_ENV=test pnpm test');
  assert.equal(mainSegment('git add src/a.js && git commit -q -m "fix: x" && git log --oneline -1'), 'git commit -q -m msg', 'not the look around after it');
  assert.equal(mainSegment('cat a.js; ls b; pnpm --version'), 'pnpm --version');
  assert.equal(mainSegment('ls && git status'), 'git status', 'only looking around: the last one');
  assert.ok(isSameJobFixed('ls -la && cat package.json; npm test 2>&1 | tail -40', 'pnpm --version; pnpm test 2>&1 | tail -40'));
});

test('soft failures: a piped command whose output says it failed, though the pipe exited 0', () => {
  assert.equal(softFailure('npm test 2>&1 | tail -40', { stdout: '> shop@1.0.0 test\n\nERR_PNPM_ONLY  This project is configured to use pnpm.', stderr: '' }), 'ERR_PNPM_ONLY This project is configured to use pnpm.');
  assert.match(softFailure('python app.py 2>&1 | head', { stdout: 'Traceback (most recent call last):\n  File "app.py"\nModuleNotFoundError: No module named flask' }), /ModuleNotFoundError/);
  assert.equal(softFailure('npm test', { stdout: 'ERR_PNPM_ONLY' }), '', 'not piped: the exit status is real');
  assert.equal(softFailure('pnpm test 2>&1 | tail', { stdout: '# pass 3\n# fail 0' }), '');
  assert.equal(softFailure('cat scripts/only-pnpm.js; ls node_modules 2>&1 | head; pnpm --version', { stdout: "console.error('ERR_PNPM_ONLY')\n12.6.0" }), '', 'the piped part is not the command doing the work');
});

test('ignored failures: interrupted, exploratory, network, denied by a hook, this machine\'s setup', () => {
  assert.equal(ignoreReason('npm test', 'Exit code 130', { interrupt: true }), 'interrupted');
  assert.equal(ignoreReason('grep -r foo src', 'Exit code 1'), 'exploratory');
  assert.equal(ignoreReason('git status', 'Exit code 128'), 'exploratory');
  assert.equal(ignoreReason('pnpm install', 'Exit code 1\nERR_SOCKET_TIMEOUT ... ETIMEDOUT'), 'network');
  assert.equal(ignoreReason('npm test', 'PreToolUse:Bash hook error: never-say-it-twice blocked this command'), 'denied by a hook');
  assert.equal(ignoreReason('git add a && git commit -m x && git log -1', 'Exit code 128\nAuthor identity unknown\n*** Please tell me who you are.'), 'machine setup');
  assert.equal(ignoreReason('npm test', NPM_ERR), '');
});

test('error lines: the telling line or two, masked and clipped', () => {
  assert.equal(errorLines(NPM_ERR), 'ERR_PNPM_ONLY: this project uses pnpm (pnpm-lock.yaml); npm is not supported');
  const e = errorLines(`Exit code 1\nError: auth failed for token ${FAKE_KEY}\n` + 'x'.repeat(400));
  assert.match(e, /\[removed\]/);
  assert.ok(!e.includes('sk-ant'));
  assert.ok(e.length <= 330);
});

// ---- Recording and pairing (lib) ------------------------------------------------------------------------

test('recording: failures are kept masked, locally, per session; a success of the same job marks the turn', () => {
  const p = project();
  const opts = { dir: p.data, root: p.root };
  const failed = { session_id: 's1', cwd: p.root, tool_input: { command: `API_TOKEN=${FAKE_KEY} npm test` }, error: NPM_ERR };
  assert.equal(onFailure(failed, opts).kind, 'recorded');
  const kept = fs.readFileSync(path.join(p.data, 'failures', 's1.json'), 'utf8');
  assert.ok(!kept.includes('sk-ant'), 'masked');
  assert.match(kept, /ERR_PNPM_ONLY/);
  assert.equal(git(p.root, 'status', '--porcelain'), '', 'nothing in the project');
  assert.equal(takeTurn(p.data, 's1'), null, 'one failure marks nothing');

  const git1 = () => null;
  const r = onSuccess({ session_id: 's1', cwd: p.root, tool_input: { command: 'pnpm test' } }, { ...opts, git: git1 });
  assert.equal(r[0].kind, 'pair');
  const turn = takeTurn(p.data, 's1');
  assert.equal(turn.lessons[0].fixed, 'pnpm test');
  assert.match(turn.lessons[0].failed[0], /\[removed\] npm test/);
  assert.equal(loadFailures(p.data, 's1').items.length, 0, 'the failure is used up');
  assert.ok(!fs.existsSync(path.join(p.data, 'failures', 's1.json')), 'empty files are removed');
});

test('recording: a retry that works, or the same command after a code fix, clears the failure without a lesson', () => {
  const p = project();
  const opts = { dir: p.data, root: p.root, git: () => null };
  onFailure({ session_id: 's1', cwd: p.root, tool_input: { command: 'pnpm test' }, error: 'Exit code 1\nAssertionError: 1 !== 2' }, opts);
  assert.equal(onSuccess({ session_id: 's1', cwd: p.root, tool_input: { command: 'pnpm test' } }, opts), null);
  assert.equal(takeTurn(p.data, 's1'), null);
  assert.equal(loadFailures(p.data, 's1').items.length, 0);
  // Other sessions are separate.
  onFailure({ session_id: 's2', cwd: p.root, tool_input: { command: 'npm test' }, error: NPM_ERR }, opts);
  assert.equal(onSuccess({ session_id: 's3', cwd: p.root, tool_input: { command: 'pnpm test' } }, opts), null);
});

test('keeps failing: the same command failing twice is offered once, never again in this project', () => {
  const p = project();
  const opts = { dir: p.data, root: p.root };
  const fail = (sid) => onFailure({ session_id: sid, cwd: p.root, tool_input: { command: 'pnpm e2e' }, error: 'Exit code 1\nError: browser not found' }, opts);
  assert.equal(REPEAT_AFTER, 2);
  assert.equal(fail('s1').kind, 'recorded');
  assert.equal(fail('s1').kind, 'repeat');
  assert.equal(takeTurn(p.data, 's1').lessons[0].kind, 'repeat');
  assert.equal(fail('s1').kind, 'recorded', 'third time: already offered');
  fail('s2');
  assert.equal(fail('s2').kind, 'recorded', 'another session: offered once per project');
  assert.equal(takeTurn(p.data, 's2'), null);
});

// ---- Bug fixes ------------------------------------------------------------------------------------------

test('bug signals: fix commit types, fix branches, the user saying it broke', () => {
  for (const s of ['fix: refresh token', 'fix(auth): x', 'bugfix: y', 'hotfix!: z', 'Fix: z']) assert.ok(isFixCommitSubject(s), s);
  for (const s of ['feat: x', 'fixture update', 'prefix: fix it', 'docs: fix typo in fix:']) assert.ok(!isFixCommitSubject(s), s);
  for (const b of ['fix/login', 'bugfix/PROJ-12-token', 'hotfix/1.2.1', 'luka/fix/x']) assert.ok(isFixBranch(b), b);
  for (const b of ['main', 'feat/fixtures', 'prefix/x']) assert.ok(!isFixBranch(b), b);
  for (const s of ["There's a bug in the login", 'this broke after the merge', 'looks like a regression', 'checkout stopped working again']) assert.ok(isBugReport(s), s);
  for (const s of ['add a login page', 'debug output please', 'break the loop early']) assert.ok(!isBugReport(s), s);
});

test('scope: the folders of the files a fix touched, tests only when nothing else changed', () => {
  assert.deepEqual(scopeForFiles(['src/auth/token.js', 'test/auth.test.js']), ['src/auth/**']);
  assert.deepEqual(scopeForFiles(['src/auth/token.js', 'src/api/http.js']), ['src/api/**', 'src/auth/**']);
  assert.deepEqual(scopeForFiles(['server.js']), ['server.js']);
  assert.deepEqual(scopeForFiles(['test/auth.test.js']), ['test/**']);
  assert.deepEqual(scopeForFiles(['src/a/1.js', 'src/b/1.js', 'src/c/1.js', 'src/d/1.js', 'src/e/1.js', 'src/f/1.js']), ['src/**']);
  assert.deepEqual(scopeForFiles(['a/1.js', 'b/1.js', 'c/1.js', 'd/1.js', 'e/1.js', 'f/1.js']), []);
});

test('fix detection after a commit: fix: type, fix/ branch with ticket, a bug said earlier; once per commit', () => {
  const p = project();
  const opts = { dir: p.data, root: p.root };
  const commit = (msg) => {
    write(p.root, 'src/auth/token.js', fs.readFileSync(path.join(p.root, 'src/auth/token.js'), 'utf8') + `// ${msg}\n`);
    git(p.root, 'commit', '-qam', msg);
    return onSuccess({ session_id: 's1', cwd: p.root, tool_input: { command: `git commit -am "${msg}"` } }, opts);
  };
  assert.equal(commit('feat: a feature'), null);
  const [fix] = commit('fix: retry after refresh');
  assert.equal(fix.kind, 'fix');
  assert.equal(fix.signal, 'commit');
  assert.equal(fix.commit, git(p.root, 'rev-parse', '--short', 'HEAD').trim());
  assert.equal(onSuccess({ session_id: 's1', cwd: p.root, tool_input: { command: 'git commit --amend --no-edit' } }, opts), null, 'same commit: once');
  write(p.root, 'src/auth/token.js', '// quoted identity\n');
  git(p.root, 'commit', '-qam', 'fix: with a one-off identity');
  const quoted = 'git -c user.name="A B" -c user.email="a@example.com" commit -q -m "fix: with a one-off identity\n\nCo-Authored-By: X <x@example.com>" && git log --oneline -1 && git status --short';
  assert.equal(onSuccess({ session_id: 's1', cwd: p.root, tool_input: { command: quoted } }, opts)[0].kind, 'fix', 'git -c name="A B" commit is a commit');

  git(p.root, 'checkout', '-qb', 'bugfix/AUTH-42-token');
  const [onBranch] = commit('chore: tidy');
  assert.equal(onBranch.signal, 'branch');
  assert.equal(onBranch.ticket, 'AUTH-42');

  git(p.root, 'checkout', '-q', 'main');
  assert.equal(commit('chore: more'), null);
  const prompt = spawnSync(hook('prompt.sh'), { input: JSON.stringify({ session_id: 's1', cwd: p.root, prompt: "There's a bug in the token refresh" }), encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }) });
  assert.equal(prompt.stdout, '', 'the prompt hook adds nothing');
  assert.equal(commit('refactor: token').at(-1).signal, 'prompt');
  assert.equal(takeTurn(p.data, 's1').lessons.length, 4);
});

// ---- Checks the script vouches for ----------------------------------------------------------------------

test('checks: a forbid-command must match what failed and not what worked; a forbid-pattern the removed line only', () => {
  assert.deepEqual(suggestCommandCheck('npm test', 'pnpm test'), { kind: 'forbid-command', pattern: '(^|[;&|(]\\s*)npm\\s' });
  assert.ok(!new RegExp(suggestCommandCheck('npm test', 'pnpm test').pattern).test('pnpm test'));
  assert.ok(new RegExp(suggestCommandCheck('python x.py', 'python3 x.py').pattern).test('cd a && python x.py'));
  assert.equal(suggestCommandCheck('pytest', 'pytest -p no:cacheprovider'), null, 'same program: the model may suggest one');
  assert.ok(commandCheckHolds({ kind: 'forbid-command', pattern: '^pytest(?!.*no:cacheprovider)' }, ['pytest'], 'pytest -p no:cacheprovider'));
  assert.ok(!commandCheckHolds({ kind: 'forbid-command', pattern: 'test' }, ['npm test'], 'pnpm test'));
  assert.ok(!commandCheckHolds({ kind: 'forbid-command', pattern: '(' }, ['npm test'], 'pnpm test'));
  const diff = '--- a/src/auth/token.js\n+++ b/src/auth/token.js\n-  return send(req);\n+  return send(await refresh(req));\n';
  assert.ok(patternCheckHolds({ kind: 'forbid-pattern', pattern: 'return send\\(req\\)' }, diff));
  assert.ok(!patternCheckHolds({ kind: 'forbid-pattern', pattern: 'send\\(' }, diff), 'it would flag the fix too');
});

// ---- End to end through the hooks -----------------------------------------------------------------------

test('end to end: npm test fails, pnpm test works → a lesson is drafted, approved, then npm test is blocked', () => {
  const p = project();
  assert.equal(post(p, 'fail', 'npm test', { error: NPM_ERR }).stdout, '', 'PostToolUseFailure adds no context');
  assert.equal(post(p, 'ok', 'pnpm test').stdout, '');
  const fake = fakeClaude(JSON.stringify({ text: 'This project uses pnpm, not npm: `npm test` fails with ERR_PNPM_ONLY.', why: 'pnpm-only lockfile', check: { kind: 'forbid-command', pattern: 'pnpm' } }));
  const s = stop(p, fake);
  assert.equal(s.status, 2, s.stderr);
  assert.equal(fake.nested(), '1', 'the model runs with the recursion guard');
  assert.match(fake.request(), /Failed \(1x\): `npm test`/);
  assert.match(fake.request(), /Worked: `pnpm test`/);
  assert.match(s.stderr, /drafted lesson\(s\) from what went wrong/);
  assert.match(s.stderr, /This project uses pnpm, not npm: `npm test` fails with ERR_PNPM_ONLY\. \(blocks the failed command\) \(from: npm test failed, pnpm test worked\) \[p1\]/);
  const tokens = Math.ceil(s.stderr.length / 4);
  assert.ok(tokens < 150, `the offer is ${tokens} tokens`);
  const later = pendingContext(loadPending(p.data, p.root).drafts);
  assert.ok(later.length / 4 < 150, `the next-session offer is ${Math.ceil(later.length / 4)} tokens`);

  const [d] = loadPending(p.data, p.root).drafts;
  assert.equal(d.lesson, 'failed-command');
  assert.equal(d.role, 'failed-command');
  assert.deepEqual(d.check, { kind: 'forbid-command', pattern: '(^|[;&|(]\\s*)npm\\s' }, "the model's check matched pnpm too: the script's is used");
  assert.deepEqual(d.scope.paths, []);
  assert.equal(git(p.root, 'status', '--porcelain'), '', 'nothing in the project until approved');

  assert.match(nsit(p, 'pending', 'list').stdout, /lesson \(failed-command\) from: npm test failed, pnpm test worked/);
  const approve = nsit(p, 'pending', 'approve');
  assert.equal(approve.status, 0, approve.stderr);
  const rule = loadLedger(p.root).rules.at(-1);
  assert.equal(rule.origin.role, 'failed-command');
  assert.equal(rule.origin.via, 'lesson');
  assert.match(fs.readFileSync(path.join(p.root, 'CLAUDE.md'), 'utf8'), /This project uses pnpm, not npm/);

  const denied = pretool(p, 'npm test');
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, new RegExp(`\\[${rule.id}\\] This project uses pnpm, not npm`));
  assert.match(denied.permissionDecisionReason, /from: failed-command · \d{4}-\d{2}-\d{2} · main@/);
  assert.equal(pretool(p, 'pnpm test'), null);
  // A denied command is not a new failure: no second lesson from the block itself.
  post(p, 'fail', 'npm test', { error: 'PreToolUse:Bash hook error: never-say-it-twice blocked this command' });
  assert.equal(loadFailures(p.data, 's1').items.length, 0);
});

test('end to end: the piped `npm test 2>&1 | tail -40` Claude actually ran, then pnpm: a lesson about `npm test`', () => {
  const p = project();
  post(p, 'ok', 'ls -la && cat package.json; npm test 2>&1 | tail -40', { stdout: '> x@1.0.0 test\n> node scripts/only-pnpm.js\n\nERR_PNPM_ONLY  This project is configured to use pnpm.' });
  assert.equal(loadFailures(p.data, 's1').items[0].cmd, 'npm test');
  post(p, 'ok', 'cd /somewhere && pnpm --version; pnpm test 2>&1 | tail -40', { stdout: '# pass 1\n# fail 0' });
  const fake = fakeClaude(JSON.stringify({ text: 'This project uses pnpm, not npm: `npm test` fails with ERR_PNPM_ONLY.' }));
  assert.equal(stop(p, fake).status, 2);
  assert.match(fake.request(), /Failed \(1x\): `npm test`\nError: ERR_PNPM_ONLY This project is configured to use pnpm\.\nWorked: `pnpm test`/);
  assert.deepEqual(loadPending(p.data, p.root).drafts[0].check, { kind: 'forbid-command', pattern: '(^|[;&|(]\\s*)npm\\s' });
});

test('end to end: a command that keeps failing is offered as "want a rule for it?"; a later fix drops the offer', () => {
  const p = project();
  const fake = fakeClaude(JSON.stringify({ text: 'Start the dev server before `pnpm e2e`: it fails with "connect refused" otherwise.', check: { kind: 'forbid-command', pattern: 'e2e' } }));
  post(p, 'fail', 'pnpm e2e', { error: 'Exit code 1\nError: browser binary missing' });
  post(p, 'fail', 'pnpm e2e', { error: 'Exit code 1\nError: browser binary missing' });
  const s = stop(p, fake);
  assert.equal(s.status, 2, s.stderr);
  assert.match(s.stderr, /This keeps failing \(from: pnpm e2e failed 2x\): want a rule for it\? Draft: Start the dev server/);
  const [d] = loadPending(p.data, p.root).drafts;
  assert.equal(d.lesson, 'keeps-failing');
  assert.equal(d.check, null, 'no block for a command with no known fix');

  // Same in another session, but the command works again before the turn ends: nothing to offer.
  const q = project();
  post(q, 'fail', 'pnpm lint', { error: 'Exit code 1\nError: config missing' });
  post(q, 'fail', 'pnpm lint', { error: 'Exit code 1\nError: config missing' });
  post(q, 'ok', 'pnpm lint');
  const s2 = stop(q, fake);
  assert.equal(s2.status, 0);
  assert.equal(loadPending(q.data, q.root).drafts.length, 0);
});

test('end to end: a fix: commit drafts a lesson scoped to the files it touched, with the commit as reference', () => {
  const p = project();
  git(p.root, 'checkout', '-qb', 'fix/AUTH-7-retry');
  write(p.root, 'src/auth/token.js', `export function retry(req) {\n  return send(refreshed(req, "${FAKE_KEY}"));\n}\n`);
  write(p.root, 'test/auth.test.js', 'test("retry refreshes", () => {});\n');
  git(p.root, 'add', '-A');
  git(p.root, 'commit', '-qm', 'fix: refresh the token before retrying a 401');
  const sha = git(p.root, 'rev-parse', '--short', 'HEAD').trim();
  assert.equal(post(p, 'ok', 'git add -A && git commit -m "fix: refresh the token before retrying a 401"').stdout, '');

  const fake = fakeClaude(JSON.stringify({ text: 'Refresh the access token before retrying a 401', why: 'stale tokens loop', check: { kind: 'forbid-pattern', pattern: 'return send\\(req\\)' } }));
  const s = stop(p, fake);
  assert.equal(s.status, 2, s.stderr);
  const req = fake.request();
  assert.match(req, new RegExp(`fixed by commit ${sha} "fix: refresh the token before retrying a 401" on branch fix/AUTH-7-retry`));
  assert.match(req, /Files the fix touched: src\/auth\/token\.js, test\/auth\.test\.js/);
  assert.match(req, /-  return send\(req\);/);
  assert.ok(!req.includes('sk-ant'), 'the diff is masked');
  assert.match(s.stderr, new RegExp(`Refresh the access token before retrying a 401; see fix ${sha}\\. \\(in src/auth/\\*\\*\\)`));

  const [d] = loadPending(p.data, p.root).drafts;
  assert.equal(d.lesson, 'bug-fix');
  assert.deepEqual(d.scope.paths, ['src/auth/**']);
  assert.deepEqual(d.check, { kind: 'forbid-pattern', pattern: 'return send\\(req\\)' }, 'matches the removed line only');
  assert.deepEqual(d.ref, { commit: sha, branch: 'fix/AUTH-7-retry', ticket: 'AUTH-7' });

  git(p.root, 'checkout', '-q', 'main');
  assert.equal(nsit(p, 'pending', 'approve').status, 0);
  const rule = loadLedger(p.root).rules.at(-1);
  assert.deepEqual([rule.origin.role, rule.origin.branch, rule.origin.commit, rule.origin.ticket], ['bug-fix', 'fix/AUTH-7-retry', sha, 'AUTH-7']);
  const files = fs.readdirSync(path.join(p.root, '.claude/rules/never-say-it-twice'));
  const scoped = fs.readFileSync(path.join(p.root, '.claude/rules/never-say-it-twice', files[0]), 'utf8');
  assert.match(scoped, /paths:\n  - "src\/auth\/\*\*"/);
  assert.match(scoped, new RegExp(`Refresh the access token before retrying a 401; see fix ${sha}`));
  assert.ok(!fs.existsSync(path.join(p.root, 'CLAUDE.md')), 'not loaded for the whole project');
});

test('a folder-scoped forbid-command lesson applies only in its folder', () => {
  const p = project();
  write(p.root, 'packages/web/package.json', '{}');
  post(p, 'fail', 'cd packages/web && npm test', { error: NPM_ERR });
  post(p, 'ok', 'cd packages/web && pnpm test');
  assert.equal(stop(p, fakeClaude(JSON.stringify({ text: 'packages/web uses pnpm, not npm.' }))).status, 2);
  assert.deepEqual(loadPending(p.data, p.root).drafts[0].scope.paths, ['packages/web/**']);
  assert.equal(nsit(p, 'pending', 'approve').status, 0);
  assert.equal(pretool(p, 'cd packages/web && npm test').permissionDecision, 'deny');
  assert.equal(pretool(p, 'npm test', path.join(p.root, 'packages/web')).permissionDecision, 'deny');
  assert.equal(pretool(p, 'npm test'), null, 'not at the root');
  assert.equal(commandDir('cd ../x && ls', 'a/b'), 'a/x');
});

// ---- Speed and failing open ------------------------------------------------------------------------------

test('fast path: an ordinary success, or a grep / interrupted failure, never starts Node and prints nothing', () => {
  const p = project();
  const node = countingNode();
  const opts = { extra: { PATH: node.PATH } };
  assert.equal(post(p, 'ok', 'ls -la', opts).stdout, '');
  assert.equal(post(p, 'ok', 'pnpm add lodash', opts).stdout, '');
  assert.equal(post(p, 'fail', 'grep -r nothing src', opts).stdout, '');
  assert.equal(post(p, 'fail', 'git status', opts).stdout, '');
  assert.equal(post(p, 'fail', 'pnpm dev', { ...opts, interrupt: true }).stdout, '');
  assert.equal(node.calls(), 0);
  post(p, 'fail', 'npm test', { ...opts, error: NPM_ERR });
  assert.equal(node.calls(), 1, 'a real failure is recorded');
  post(p, 'ok', 'ls', { ...opts, sid: 'other' });
  assert.equal(node.calls(), 1, "another session's failure: still no Node");
  post(p, 'ok', 'ls', opts);
  assert.equal(node.calls(), 1, "a failure in this session, but `ls` can't fix `npm test`: still no Node");
  assert.equal(fs.readFileSync(path.join(p.data, 'failures', 's1.words'), 'utf8'), 'npm\npnpm\nyarn\nbun\n');
  post(p, 'ok', 'pnpm --version', opts);
  assert.equal(node.calls(), 2, 'a command of the same family: Node pairs');
  post(p, 'ok', 'git commit -m "feat: x"', opts);
  assert.equal(node.calls(), 3, 'a commit may be a fix');
});

test('fails open: nested, no data folder, no node, failing or garbled model, broken state', () => {
  const p = project();
  assert.equal(post(p, 'fail', 'npm test', { error: NPM_ERR, extra: { [NESTED_ENV]: '1' } }).stdout, '');
  assert.ok(!fs.existsSync(path.join(p.data, 'failures')), 'nested: nothing recorded');
  const noData = spawnSync(hook('posttool.sh'), ['fail'], { input: '{"session_id":"s1","tool_name":"Bash","tool_input":{"command":"npm test"},"error":"x"}', encoding: 'utf8', env: env() });
  assert.equal(noData.status, 0);
  assert.equal(noData.stdout, '');
  const noNode = post(p, 'fail', 'npm test', { error: NPM_ERR, extra: { PATH: '/usr/bin:/bin' } });
  assert.deepEqual([noNode.status, noNode.stdout], [0, '']);
  assert.equal(post(p, 'fail', 'not json at all', { error: '' }).status, 0);

  post(p, 'fail', 'npm test', { error: NPM_ERR });
  post(p, 'ok', 'pnpm test');
  assert.equal(stop(p, fakeClaude('', { fail: true })).status, 0, 'failing model: nothing offered');
  post(p, 'fail', 'python x.py', { error: 'Exit code 127\npython: command not found' });
  post(p, 'ok', 'python3 x.py');
  assert.equal(stop(p, fakeClaude('sorry, no JSON here')).status, 0, 'garbled answer: nothing offered');
  assert.equal(loadPending(p.data, p.root).drafts.length, 0);

  fs.writeFileSync(path.join(p.data, 'failures', 's9.json'), '{broken');
  assert.equal(post(p, 'ok', 'pnpm test', { sid: 's9' }).status, 0);
  assert.equal(post(p, 'fail', 'npm test', { sid: 's9', error: NPM_ERR }).status, 0);
});

test('the lesson offer stays short with captured rules in the same batch', () => {
  const msg = rewakeMessage([
    { pid: 'p1', text: 'Use pnpm for everything.', scope: { paths: [] } },
    { pid: 'p2', text: 'Refresh the access token before retrying a 401; see fix 3f9a2c1.', scope: { paths: ['src/auth/**'] }, lesson: 'bug-fix', note: 'fix 3f9a2c1 on fix/AUTH-7' },
  ]);
  assert.match(msg, /noted 1 rule\(s\) the user stated/);
  assert.match(msg, /drafted lesson\(s\) from what went wrong/);
  assert.match(msg, /see fix 3f9a2c1\. \(in src\/auth\/\*\*\) \(from: fix 3f9a2c1 on fix\/AUTH-7\) \[p2\]/);
  assert.ok(msg.length / 4 < 150, `${Math.ceil(msg.length / 4)} tokens`);
});
