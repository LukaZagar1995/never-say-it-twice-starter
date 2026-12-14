// Slice 4: expiry conditions (D16), each kind, and the cases where git or the files can't tell (never expire).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openRepo } from '../lib/repo.mjs';
import { checkExpiry, compareVersions, parseVersion, minVersion, lockVersion } from '../lib/expiry.mjs';
import { addRule, emptyLedger } from '../lib/ledger.mjs';

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (root, f, c) => {
  fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
  fs.writeFileSync(path.join(root, f), c);
};
const commit = (root, msg = 'c') => {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', msg);
  return git(root, 'rev-parse', '--short', 'HEAD');
};

function repoWithMain() {
  const root = tmp('nsit-exp-');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/legacy/a.js', 'old\n');
  commit(root, 'init');
  return root;
}

/** A rule as the ledger would hold it, made at the current HEAD. */
const ruleAt = (root, expiry) => {
  const commitId = git(root, 'rev-parse', '--short', 'HEAD');
  return addRule(emptyLedger(), { text: 'Leave src/legacy alone', scope: { paths: ['src/legacy/**'] }, expiry }, { git: { branch: 'main', commit: commitId } });
};
const check = (root, rule, opts = {}) => checkExpiry(openRepo(root), rule, { today: '2026-12-14', ...opts });
const merged = { kind: 'branch-merged', branch: 'redesign' };

test('branch-merged: a merged branch expires the rule (merge commit, or a fast-forward seen coming)', () => {
  for (const ff of [false, true]) {
    const root = repoWithMain();
    const rule = ruleAt(root, merged);
    git(root, 'checkout', '-qb', 'redesign');
    write(root, 'src/new.js', 'x\n');
    commit(root, 'redesign');
    git(root, 'checkout', '-q', 'main');
    const tips = {};
    assert.equal(check(root, rule, { tips }).state, 'ok', 'not merged yet');
    assert.equal(tips.redesign.ahead, true, 'seen ahead of main');
    git(root, 'merge', '-q', ff ? '--ff-only' : '--no-ff', 'redesign', ...(ff ? [] : ['-m', 'merge it']));
    const res = check(root, rule, { tips: ff ? tips : {} });
    assert.equal(res.state, 'expired', `ff=${ff}`);
    assert.match(res.reason, /redesign is merged into main/);
  }
});

test('branch-merged: a fast-forward no session saw coming is unsure', () => {
  const root = repoWithMain();
  const rule = ruleAt(root, merged);
  git(root, 'checkout', '-qb', 'redesign');
  write(root, 'src/new.js', 'x\n');
  commit(root, 'redesign');
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--ff-only', 'redesign');
  assert.equal(check(root, rule, { tips: {} }).state, 'unsure');
});

test('branch-merged: a branch with no commits of its own is not "merged"', () => {
  const root = repoWithMain();
  const rule = ruleAt(root, merged);
  write(root, 'ledger.json', '{}'); // the rule's own commit lands after it was made
  commit(root, 'save rules');
  git(root, 'branch', 'redesign'); // same commit as main
  const tips = {};
  assert.notEqual(check(root, rule, { tips }).state, 'expired');
  assert.notEqual(check(root, rule, { tips }).state, 'expired');
});

test("branch-merged: unknown branch, no default branch, no git: unsure, never expired", () => {
  const root = repoWithMain();
  assert.equal(check(root, ruleAt(root, merged)).state, 'unsure'); // no branch "redesign" anywhere

  const other = tmp('nsit-exp-');
  git(other, 'init', '-q', '-b', 'trunk');
  write(other, 'a', '1');
  commit(other);
  git(other, 'branch', 'redesign');
  assert.equal(check(other, ruleAt(other, merged)).state, 'unsure'); // no main, master or origin/HEAD

  const plain = tmp('nsit-exp-');
  assert.equal(check(plain, addRule(emptyLedger(), { text: 'x', expiry: merged })).state, 'unsure');
  assert.equal(check(root, ruleAt(root, { kind: 'branch-merged', branch: 'main' })).state, 'unsure');
});

test('branch-merged: deleted after merging counts when its tip is reachable (remembered tip or merge commit)', () => {
  const root = repoWithMain();
  const rule = ruleAt(root, merged);
  git(root, 'checkout', '-qb', 'redesign');
  write(root, 'src/new.js', 'x\n');
  commit(root);
  git(root, 'checkout', '-q', 'main');
  const tips = {};
  assert.equal(check(root, rule, { tips }).state, 'ok');
  assert.ok(tips.redesign, 'the live tip is remembered');
  git(root, 'merge', '-q', '--ff-only', 'redesign');
  git(root, 'branch', '-D', 'redesign');
  assert.equal(check(root, rule, { tips }).state, 'expired');
  assert.equal(check(root, rule, { tips: {} }).state, 'unsure', 'fast-forward, deleted, never seen: unsure');

  // A merge commit names the branch: its second parent is the tip.
  const r2 = repoWithMain();
  const rule2 = ruleAt(r2, merged);
  git(r2, 'checkout', '-qb', 'redesign');
  write(r2, 'src/new.js', 'x\n');
  commit(r2);
  git(r2, 'checkout', '-q', 'main');
  git(r2, 'merge', '-q', '--no-ff', 'redesign', '-m', "Merge branch 'redesign'");
  git(r2, 'branch', '-D', 'redesign');
  const res = check(r2, rule2, { tips: {} });
  assert.equal(res.state, 'expired');
  assert.match(res.reason, /branch deleted/);
});

test('branch-merged: a squash merge then delete is unsure, so the rule stays', () => {
  const root = repoWithMain();
  const rule = ruleAt(root, merged);
  git(root, 'checkout', '-qb', 'redesign');
  write(root, 'src/new.js', 'x\n');
  commit(root);
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--squash', 'redesign');
  commit(root, 'redesign (#3)');
  git(root, 'branch', '-D', 'redesign');
  assert.equal(check(root, rule, { tips: {} }).state, 'unsure');
});

test("branch-merged: the default branch comes from origin/HEAD", () => {
  const root = repoWithMain();
  const rule = ruleAt(root, merged);
  git(root, 'checkout', '-qb', 'redesign');
  write(root, 'src/new.js', 'x\n');
  const tip = commit(root);
  git(root, 'checkout', '-q', 'main');
  // origin's default is "trunk"; it gets the branch (a fast-forward seen coming), local main doesn't.
  git(root, 'update-ref', 'refs/remotes/origin/trunk', 'main');
  git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const tips = {};
  assert.equal(check(root, rule, { tips }).state, 'ok');
  git(root, 'update-ref', 'refs/remotes/origin/trunk', tip);
  const res = check(root, rule, { tips });
  assert.equal(res.state, 'expired');
  assert.match(res.reason, /into trunk/);
});

test('path-exists and path-gone, files and globs', () => {
  const root = repoWithMain();
  const r = (expiry) => addRule(emptyLedger(), { text: 'x', expiry });
  assert.equal(check(root, r({ kind: 'path-exists', path: 'src/v2' })).state, 'ok');
  write(root, 'src/v2/index.js', '1');
  assert.equal(check(root, r({ kind: 'path-exists', path: 'src/v2' })).state, 'expired');
  assert.equal(check(root, r({ kind: 'path-exists', path: 'src/**/*.ts' })).state, 'ok');
  assert.equal(check(root, r({ kind: 'path-gone', path: 'src/legacy' })).state, 'ok');
  fs.rmSync(path.join(root, 'src/legacy'), { recursive: true });
  const gone = check(root, r({ kind: 'path-gone', path: 'src/legacy' }));
  assert.equal(gone.state, 'expired');
  assert.match(gone.reason, /src\/legacy is gone/);
  // A glob outside git can't be listed: unsure.
  assert.equal(check(tmp('nsit-exp-'), r({ kind: 'path-exists', path: 'src/**/*.ts' })).state, 'unsure');
});

test('dependency: present, absent and >= version from package.json and lockfiles, no network', () => {
  const root = tmp('nsit-dep-');
  const dep = (condition, pkg = 'react') => addRule(emptyLedger(), { text: 'x', expiry: { kind: 'dependency', package: pkg, condition } });
  assert.equal(check(root, dep('present')).state, 'unsure', 'no package.json, no lockfile');
  write(root, 'package.json', JSON.stringify({ dependencies: { react: '^18.2.0' }, devDependencies: { vitest: 'latest' } }));
  assert.equal(check(root, dep('present')).state, 'expired');
  assert.equal(check(root, dep('absent')).state, 'ok');
  assert.equal(check(root, dep('absent', 'moment')).state, 'expired');
  assert.equal(check(root, dep('present', 'moment')).state, 'ok');
  assert.equal(check(root, dep('>=19')).state, 'ok', '^18.2.0 is below 19');
  assert.equal(check(root, dep('>=18.1')).state, 'expired');
  assert.equal(check(root, dep('>=2', 'vitest')).state, 'unsure', '"latest" says no version');
  assert.equal(check(root, dep('>=19', 'moment')).state, 'ok', 'not a dependency: not at any version');

  // The lockfile's installed version wins over the range.
  write(root, 'package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/react': { version: '19.0.1' } } }));
  assert.equal(check(root, dep('>=19')).state, 'expired');
  assert.match(check(root, dep('>=19')).reason, /react is at 19\.0\.1/);

  fs.writeFileSync(path.join(root, 'package.json'), '{ not json');
  assert.equal(check(root, dep('absent', 'moment')).state, 'unsure', 'unreadable package.json');
});

test('dependency: pnpm and yarn lockfiles', () => {
  assert.equal(lockVersion('pnpm-lock.yaml', "lockfileVersion: '9.0'\npackages:\n\n  react@19.1.0:\n    resolution: {}\n", 'react'), '19.1.0');
  assert.equal(lockVersion('pnpm-lock.yaml', "lockfileVersion: '6.0'\npackages:\n  /react@18.3.1:\n    resolution: {}\n", 'react'), '18.3.1');
  assert.equal(lockVersion('pnpm-lock.yaml', "importers:\n  .:\n    dependencies:\n      react:\n        specifier: ^19\n        version: 19.0.0\n", 'react'), '19.0.0');
  assert.equal(lockVersion('yarn.lock', '"react@^18.0.0":\n  version "18.2.0"\n  resolved "x"\n', 'react'), '18.2.0');
  assert.equal(lockVersion('yarn.lock', '"react@npm:^19.0.0":\n  version: 19.0.0\n', 'react'), '19.0.0');
  assert.equal(lockVersion('yarn.lock', '"react-dom@^18.0.0":\n  version "18.2.0"\n', 'react'), null);
});

test('versions: parse, compare, lowest version of a range', () => {
  assert.equal(compareVersions(parseVersion('2.0.0-beta.1'), parseVersion('2.0.0')), -1);
  assert.equal(compareVersions(parseVersion('2.1'), parseVersion('2.0.9')), 1);
  assert.equal(compareVersions(parseVersion('v3'), parseVersion('3.0.0')), 0);
  assert.deepEqual(minVersion('~1.4.2'), [1, 4, 2, null]);
  assert.deepEqual(minVersion('>=2.0.0'), [2, 0, 0, null]);
  for (const r of ['latest', '*', '1.x || 2.x', 'workspace:*', 'github:a/b', '<3']) assert.equal(minVersion(r), null, r);
});

test('revisit: a reached date is a revisit, not an expiry; a future one is ok', () => {
  const root = tmp('nsit-rev-');
  const r = (date) => addRule(emptyLedger(), { text: 'x', expiry: { kind: 'revisit', date } });
  assert.equal(check(root, r('2026-12-14')).state, 'revisit');
  assert.equal(check(root, r('2026-01-01')).state, 'revisit');
  assert.equal(check(root, r('2027-02-01')).state, 'ok');
});

test('the ledger validates dependency conditions', () => {
  const l = emptyLedger();
  assert.throws(() => addRule(l, { text: 'x', expiry: { kind: 'dependency', package: 'react', condition: 'changes' } }));
  assert.equal(addRule(l, { text: 'x', expiry: { kind: 'dependency', package: 'react', condition: '>= 19' } }).expiry.condition, '>=19');
  assert.equal(addRule(l, { text: 'y', expiry: { kind: 'dependency', package: 'react' } }).expiry.condition, 'present');
});
