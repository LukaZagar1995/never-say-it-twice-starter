import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as standalone from '../export/check.mjs';
import { parseDiff, inScope, globToRegExp, isOwnFile } from '../lib/checks.mjs';
import { emptyLedger, addRule, saveLedger, LEDGER_REL } from '../lib/ledger.mjs';
import { insertBlock, stripBlock, hookBlock, HOOK_START, CHECK_SCRIPT_REL, WORKFLOW_REL } from '../lib/export.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nsit = path.join(here, '..', 'bin', 'nsit');
const SOURCE = path.join(here, '..', 'export', 'check.mjs');

// Plain git, no user or system config (no global core.hooksPath), with a fixed identity.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  NSIT_PROJECT_DIR: '',
  CLAUDE_CODE_SESSION_ID: '',
};
const git = (root, ...args) => execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (root, msg = 'change') => spawnSync('git', ['commit', '-q', '-m', msg], { cwd: root, env: GIT_ENV, encoding: 'utf8' });
const nsitRun = (root, args) => spawnSync(nsit, args, { cwd: root, env: { ...GIT_ENV, CLAUDE_PLUGIN_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-data-')) }, encoding: 'utf8' });
const write = (root, rel, content) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

/** A repo with two rules a script can check, one prose rule and one command rule, committed. */
function repo({ commitFirst = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-export-'));
  git(root, 'init', '-q', '-b', 'main');
  const l = emptyLedger();
  addRule(l, { text: 'Use the logger in src, never console.log', why: 'logs go to the collector', scope: { paths: ['src/**'] }, check: { kind: 'forbid-pattern', pattern: 'console\\.log\\(' } });
  addRule(l, { text: 'No .only in tests', strength: 'block', scope: { paths: ['test/**'] }, check: { kind: 'forbid-pattern', pattern: '\\.only\\(' } });
  addRule(l, { text: 'Route handlers never query the database directly', scope: { paths: ['src/routes/**'] } });
  addRule(l, { text: 'Use pnpm, never npm', check: { kind: 'forbid-command', pattern: '(^|[;&|]\\s*)npm\\s' } });
  saveLedger(root, l);
  if (commitFirst) {
    git(root, 'add', '-A');
    assert.equal(commit(root, 'rules').status, 0);
  }
  return root;
}

test('the standalone script agrees with the plugin on diffs, scopes and its own files', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1,0 +2,2 @@', '+one', '+two',
    'diff --git a/old.js b/old.js', 'deleted file mode 100644', '--- a/old.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone',
    'diff --git "a/sp ace.js" "b/sp ace.js"', '--- "a/sp ace.js"', '+++ "b/sp ace.js"', '@@ -0,0 +1 @@', '+x',
  ].join('\n');
  assert.deepEqual(standalone.parseDiff(diff), parseDiff(diff));
  const globs = ['src/**', 'src/*.js', '*.md', '**/test/**', 'src/{a,b}.js', 'lib', 'packages/*/src/**', 'a?.js'];
  const files = ['src/a.js', 'src/deep/b.js', 'README.md', 'docs/x.md', 'pkg/test/t.js', 'src/b.js', 'lib/x.js', 'packages/web/src/i.ts', 'ab.js', 'other.js'];
  for (const g of globs) {
    assert.equal(String(standalone.globToRegExp(g)), String(globToRegExp(g)), g);
    for (const f of files) assert.equal(standalone.inScope([g], f), inScope([g], f), `${g} ${f}`);
  }
  for (const f of ['.claude/never-say-it-twice/ledger.json', '.claude/rules/never-say-it-twice/x.md', 'src/a.js']) {
    assert.equal(standalone.isOwnFile(f), isOwnFile(f), f);
  }
});

test('the standalone script needs nothing but Node: no imports outside node:, no network', () => {
  const src = fs.readFileSync(SOURCE, 'utf8');
  const imports = [...src.matchAll(/\bfrom\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)/g)].map((m) => m[1] || m[2]);
  assert.ok(imports.length && imports.every((m) => m.startsWith('node:')), imports.join(', '));
  assert.ok(!/node:(https?|net|dgram|tls)|fetch\(/.test(src));
});

test('a plain git commit with no Claude: blocked by a rule, passes once fixed; out-of-scope files ignored', () => {
  const root = repo();
  const r = nsitRun(root, ['export-checks', '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(root, CHECK_SCRIPT_REL)));
  assert.equal(fs.readFileSync(path.join(root, CHECK_SCRIPT_REL), 'utf8'), fs.readFileSync(SOURCE, 'utf8'));
  git(root, 'add', CHECK_SCRIPT_REL);
  assert.equal(commit(root, 'checks').status, 0);

  write(root, 'src/greet.js', 'export function hi() {\n  console.log("hi");\n}\n');
  write(root, 'scripts/dev.js', 'console.log("out of scope");\n');
  git(root, 'add', '-A');
  const blocked = commit(root, 'greet');
  assert.equal(blocked.status, 1);
  const ledger = JSON.parse(fs.readFileSync(path.join(root, LEDGER_REL), 'utf8'));
  const logger = ledger.rules.find((r) => r.text.startsWith('Use the logger'));
  assert.match(blocked.stderr, new RegExp(`\\[${logger.id}\\] Use the logger in src, never console\\.log`));
  assert.match(blocked.stderr, /why: logs go to the collector/);
  assert.match(blocked.stderr, /src\/greet\.js:2 {2}console\.log\("hi"\);/);
  assert.doesNotMatch(blocked.stderr, /scripts\/dev\.js/, 'a file outside the rule scope is not checked');
  assert.equal(git(root, 'rev-list', '--count', 'HEAD').trim(), '2', 'nothing was committed');

  write(root, 'src/greet.js', 'import { log } from "./log.js";\nexport function hi() {\n  log("hi");\n}\n');
  git(root, 'add', '-A');
  const ok = commit(root, 'greet, fixed');
  assert.equal(ok.status, 0, ok.stderr);

  // A line already committed isn't "added" again; removing a bad line is fine.
  write(root, 'src/legacy.js', 'console.log(1);\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--no-verify', '-m', 'legacy, by hand');
  write(root, 'src/legacy.js', 'console.log(1);\nexport const x = 1;\n');
  git(root, 'add', '-A');
  assert.equal(commit(root, 'touch legacy').status, 0);
  fs.writeFileSync(path.join(root, 'src/legacy.js'), 'export const x = 1;\n');
  git(root, 'add', '-A');
  assert.equal(commit(root, 'drop the log').status, 0);
});

test('the check script: first commit, own files, broken or missing ledger, --list, --base', () => {
  const root = repo({ commitFirst: false });
  fs.mkdirSync(path.join(root, '.claude/never-say-it-twice'), { recursive: true });
  fs.copyFileSync(SOURCE, path.join(root, CHECK_SCRIPT_REL));
  const check = (...args) => spawnSync(process.execPath, [CHECK_SCRIPT_REL, ...args], { cwd: root, env: GIT_ENV, encoding: 'utf8' });
  write(root, 'src/a.js', 'console.log(1)\n');
  git(root, 'add', '-A');
  assert.equal(check().status, 1, 'the first commit (no HEAD yet) is checked too');
  git(root, 'rm', '-q', '--cached', 'src/a.js');
  assert.equal(check().status, 0, 'the ledger itself names console.log: never checked');

  const list = check('--list');
  assert.match(list.stdout, /Checked here \(2\)/);
  assert.match(list.stdout, /Not checkable without Claude \(2\):[\s\S]*(Route handlers[\s\S]*Use pnpm|Use pnpm[\s\S]*Route handlers)/);

  git(root, 'commit', '-q', '-m', 'base');
  git(root, 'checkout', '-q', '-b', 'feature');
  write(root, 'test/a.test.js', 'it.only("x", () => {})\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'only');
  const pr = check('--base', 'main');
  assert.equal(pr.status, 1);
  assert.match(pr.stderr, /broken by the changes since main/);
  assert.match(pr.stderr, /test\/a\.test\.js:1/);
  assert.equal(check('--base', 'no-such-ref').status, 2);

  fs.writeFileSync(path.join(root, LEDGER_REL), '{ not json');
  const broken = check();
  assert.equal(broken.status, 0, 'a broken ledger never blocks');
  assert.match(broken.stderr, /could not be read/);
  fs.rmSync(path.join(root, LEDGER_REL));
  assert.equal(check().status, 0);
});

test('preview writes nothing and lists what is not checkable without Claude', () => {
  const root = repo();
  const before = git(root, 'status', '--porcelain', '--ignored');
  const r = nsitRun(root, ['export-checks']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Would write \(nothing is written until you approve\)/);
  assert.match(r.stdout, /check\.mjs: new/);
  assert.match(r.stdout, /pre-commit hook \.git\/hooks\/pre-commit: new/);
  assert.match(r.stdout, /Checked without Claude \(2\)/);
  assert.match(r.stdout, /Not checkable without Claude \(2\):[\s\S]*(prose rule[\s\S]*command rule|command rule[\s\S]*prose rule)/);
  assert.doesNotMatch(r.stdout, /never-say-it-twice\.yml/, 'CI only on request');
  assert.equal(git(root, 'status', '--porcelain', '--ignored'), before);
  assert.ok(!fs.existsSync(path.join(root, '.git/hooks/pre-commit')));
});

test('hook install: new, unchanged on a rerun, chained into a shell hook that still runs, removed again', () => {
  const root = repo();
  const hook = path.join(root, '.git/hooks/pre-commit');
  const original = '#!/bin/bash\n# my own hook\necho ran > "$(git rev-parse --show-toplevel)/.hook-ran"\nexit 0\n';
  fs.writeFileSync(hook, original, { mode: 0o755 });
  const r = nsitRun(root, ['export-checks', '--apply']);
  assert.match(r.stdout, /added to your existing hook, which runs after ours/);
  const chained = fs.readFileSync(hook, 'utf8');
  assert.ok(chained.startsWith('#!/bin/bash\n' + HOOK_START), 'ours runs first, right after the shebang');
  assert.ok(chained.includes('# my own hook\necho ran'), 'the existing hook is kept');
  assert.ok(fs.statSync(hook).mode & 0o100);

  assert.match(nsitRun(root, ['export-checks', '--apply']).stdout, /already installed/);
  assert.equal(fs.readFileSync(hook, 'utf8'), chained, 'a rerun changes nothing');

  write(root, 'src/ok.js', 'export const ok = 1;\n');
  git(root, 'add', 'src/ok.js');
  assert.equal(commit(root).status, 0);
  assert.ok(fs.existsSync(path.join(root, '.hook-ran')), 'the chained hook still runs');
  fs.rmSync(path.join(root, '.hook-ran'));
  write(root, 'src/bad.js', 'console.log(2)\n');
  git(root, 'add', 'src/bad.js');
  assert.equal(commit(root).status, 1);
  assert.ok(!fs.existsSync(path.join(root, '.hook-ran')), 'blocked before the rest of the hook');

  const rm = nsitRun(root, ['export-checks', '--remove']);
  assert.match(rm.stdout, /Took our part out/);
  assert.equal(fs.readFileSync(hook, 'utf8'), original, 'unchaining restores the hook exactly');

  const solo = repo();
  nsitRun(solo, ['export-checks', '--apply']);
  assert.match(nsitRun(solo, ['export-checks', '--remove']).stdout, /Removed the pre-commit hook/);
  assert.ok(!fs.existsSync(path.join(solo, '.git/hooks/pre-commit')));
});

test('hook install refuses hooks it cannot safely change, and says so', () => {
  const cases = [
    ['#!/usr/bin/env python3\nprint("hi")\n', /not a shell script \(\/usr\/bin\/env python3\)/],
    ['#!/usr/bin/env bash\n# File generated by pre-commit: https://pre-commit.com\nexec x\n', /managed by the pre-commit framework/],
    ['#!/bin/sh\n# lefthook\ncall_lefthook run "pre-commit" "$@"\n', /managed by lefthook/],
  ];
  for (const [content, why] of cases) {
    const root = repo();
    const hook = path.join(root, '.git/hooks/pre-commit');
    fs.writeFileSync(hook, content, { mode: 0o755 });
    const r = nsitRun(root, ['export-checks', '--apply']);
    assert.equal(r.status, 1);
    assert.match(r.stdout, why);
    assert.match(r.stdout, /node \.claude\/never-say-it-twice\/check\.mjs/, 'gives the line to add by hand');
    assert.equal(fs.readFileSync(hook, 'utf8'), content, 'the hook is untouched');
    assert.ok(fs.existsSync(path.join(root, CHECK_SCRIPT_REL)), 'the script is still written');
  }
  const linked = repo();
  const target = path.join(linked, 'shared-hook');
  fs.writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.symlinkSync(target, path.join(linked, '.git/hooks/pre-commit'));
  assert.match(nsitRun(linked, ['export-checks', '--apply']).stdout, /is a link to another file/);
  assert.equal(fs.readFileSync(target, 'utf8'), '#!/bin/sh\nexit 0\n');
});

test('core.hooksPath: the hook goes where git runs hooks from, and blocks there', () => {
  const root = repo();
  git(root, 'config', 'core.hooksPath', '.githooks');
  const r = nsitRun(root, ['export-checks', '--apply']);
  assert.match(r.stdout, /pre-commit hook \.githooks\/pre-commit \(from core\.hooksPath\): new/);
  assert.ok(fs.existsSync(path.join(root, '.githooks/pre-commit')));
  assert.ok(!fs.existsSync(path.join(root, '.git/hooks/pre-commit')));
  write(root, 'src/bad.js', 'console.log(3)\n');
  git(root, 'add', 'src/bad.js');
  assert.equal(commit(root).status, 1);

  // husky 9 points core.hooksPath at .husky/_ and runs .husky/pre-commit: that is the file to change.
  const husky = repo();
  write(husky, '.husky/_/pre-commit', '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
  write(husky, '.husky/pre-commit', 'npm test\n');
  git(husky, 'config', 'core.hooksPath', '.husky/_');
  const h = nsitRun(husky, ['export-checks']);
  assert.match(h.stdout, /pre-commit hook \.husky\/pre-commit \(husky\): added to your existing hook/);
  nsitRun(husky, ['export-checks', '--apply']);
  assert.ok(fs.readFileSync(path.join(husky, '.husky/pre-commit'), 'utf8').startsWith(HOOK_START));
  assert.equal(fs.readFileSync(path.join(husky, '.husky/_/pre-commit'), 'utf8'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
});

test('a project in a subfolder of the repository: the hook finds the script from the top', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-mono-'));
  git(top, 'init', '-q', '-b', 'main');
  const app = path.join(top, 'apps/web');
  const l = emptyLedger();
  addRule(l, { text: 'Use the logger, never console.log', check: { kind: 'forbid-pattern', pattern: 'console\\.log' } });
  saveLedger(app, l);
  const r = spawnSync(nsit, ['export-checks', '--apply'], { cwd: app, env: { ...GIT_ENV, NSIT_PROJECT_DIR: app }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(path.join(top, '.git/hooks/pre-commit'), 'utf8'), /"apps\/web\/\.claude\/never-say-it-twice\/check\.mjs"/);
  write(top, 'apps/web/src/a.js', 'console.log(1)\n');
  write(top, 'tools/x.js', 'console.log(1)\n');
  git(top, 'add', 'tools/x.js');
  assert.equal(commit(top, 'outside the project').status, 0, 'files outside the project folder are not its rules\' business');
  git(top, 'add', 'apps/web/src/a.js');
  const blocked = commit(top, 'inside');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /src\/a\.js:1/);
});

test('CI workflow only with --ci; never overwrites one that is not ours', () => {
  const root = repo();
  const r = nsitRun(root, ['export-checks', '--ci', '--apply']);
  assert.equal(r.status, 0, r.stderr);
  const wf = fs.readFileSync(path.join(root, WORKFLOW_REL), 'utf8');
  assert.match(wf, /on: pull_request/);
  assert.match(wf, /fetch-depth: 0/);
  assert.match(wf, /node \.claude\/never-say-it-twice\/check\.mjs --base "origin\/\$\{\{ github\.base_ref \}\}"/);
  assert.match(nsitRun(root, ['export-checks', '--ci']).stdout, /never-say-it-twice\.yml: already up to date/);

  const other = repo();
  write(other, WORKFLOW_REL, 'name: theirs\n');
  const o = nsitRun(other, ['export-checks', '--ci', '--apply']);
  assert.match(o.stdout, /refused, .*wasn't written by never-say-it-twice/);
  assert.equal(fs.readFileSync(path.join(other, WORKFLOW_REL), 'utf8'), 'name: theirs\n');
});

test('block insert and strip are exact inverses', () => {
  const block = hookBlock('.claude/never-say-it-twice/check.mjs');
  for (const content of ['#!/bin/sh\necho hi\n', 'npm test\n', '#!/bin/sh', '#!/bin/sh\n\nset -e\nexit 0\n']) {
    const withBlock = insertBlock(content, block);
    assert.ok(withBlock.includes(HOOK_START));
    assert.equal(insertBlock(withBlock, block), withBlock);
    assert.equal(stripBlock(withBlock).replace(/\n+$/, ''), content.replace(/\n+$/, ''));
  }
  assert.match(hookBlock('a "b" $c/check.mjs'), /"a \\"b\\" \\\$c\/check\.mjs"/, 'paths are shell-quoted');
});
