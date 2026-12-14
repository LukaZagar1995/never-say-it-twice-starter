// Slice 4: anchors (D17): extraction from a rule, recording what exists, backfill, missing-anchor checks and
// scripted repoint suggestions from git's rename detection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openRepo } from '../lib/repo.mjs';
import {
  anchorCandidates, recordAnchors, attachAnchors, loadAnchorCache, checkAnchors, suggestRepoint, replacePaths, knownRenames,
} from '../lib/anchors.mjs';
import { addRule, emptyLedger } from '../lib/ledger.mjs';

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (root, f, c) => {
  fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
  fs.writeFileSync(path.join(root, f), c);
};
const rule = (text, extra = {}) => addRule(emptyLedger(), { text, ...extra });
const kinds = (anchors) => anchors.map((a) => `${a.kind}:${a.value}`).sort();

function project() {
  const root = tmp('nsit-anc-');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/api/http.js', 'export async function fetchJson(url) { return (await fetch(url)).json(); }\n');
  write(root, 'src/ui/button.js', 'import { fetchJson } from "../api/http.js";\nexport const Button = 1;\n');
  write(root, 'package.json', JSON.stringify({ scripts: { 'test:unit': 'node --test', build: 'node build.js' } }));
  write(root, 'Makefile', 'lint:\n\techo lint\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  return root;
}

test('anchor candidates: scope globs, backticked and plain paths, identifiers, scripts, make targets', () => {
  const r = rule('Call `fetchJson` from src/api/http.js; run `pnpm test:unit` and make lint before pushing, then npm run build.', { scope: { paths: ['src/**'] } });
  assert.deepEqual(kinds(anchorCandidates(r)), [
    'glob:src/**', 'ident:fetchJson', 'make:lint', 'path:src/api/http.js', 'script:build', 'script:test:unit',
  ]);
  // Plain code-shaped words count too; package manager built-ins are not scripts.
  assert.deepEqual(kinds(anchorCandidates(rule('Wrap handlers in withAuth and use pnpm add, never npm install'))), ['ident:withAuth']);
  // Backticked file names, URLs skipped.
  assert.deepEqual(kinds(anchorCandidates(rule('Keep `package.json` scripts short; see `https://example.com/docs/x`'))), ['path:package.json']);
});

test("anchor candidates: what a rule bans is not an anchor (never / don't / instead of / its own check)", () => {
  assert.deepEqual(kinds(anchorCandidates(rule('Use `dayjs` instead of `moment`'))), ['ident:dayjs']);
  assert.deepEqual(kinds(anchorCandidates(rule('Never use `axios`; use `fetchJson`'))), ['ident:fetchJson']);
  assert.deepEqual(kinds(anchorCandidates(rule("Don't call `fetch` directly, go through `fetchJson`"))), ['ident:fetchJson']);
  const withCheck = rule('Log with `logger`, `console.log` leaks data', { check: { kind: 'forbid-pattern', pattern: 'console\\.log\\(' } });
  assert.deepEqual(kinds(anchorCandidates(withCheck)), ['ident:logger']);
});

test('recording keeps only anchors that exist now', () => {
  const root = project();
  const r = rule('Use `fetchJson` from src/api/http.js, not src/api/client.js; `pnpm test:unit` and `make deploy`; `notThere`.', { scope: { paths: ['src/**', 'lib/**'] } });
  assert.deepEqual(kinds(recordAnchors(openRepo(root), r)), ['glob:src/**', 'ident:fetchJson', 'path:src/api/http.js', 'script:test:unit']);
  // An identifier only counts inside the rule's scope.
  const scoped = rule('Export `Button` components', { scope: { paths: ['src/api/**'] } });
  assert.deepEqual(kinds(recordAnchors(openRepo(root), scoped)), ['glob:src/api/**']);
});

test('anchors live in a local cache: worked out once for active rules, again when the rule changes', () => {
  const root = project();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-anc-')));
  const ledger = emptyLedger();
  const a = addRule(ledger, { text: 'Go through src/api/http.js for HTTP' });
  const b = addRule(ledger, { text: 'Old rule', scope: { paths: ['src/**'] } });
  b.status = 'retired';
  assert.equal(attachAnchors(ledger, { dir, root, repo: openRepo(root) }), 1);
  assert.deepEqual(kinds(a.anchors), ['path:src/api/http.js']);
  assert.equal(b.anchors, undefined, 'only active rules');
  assert.deepEqual(kinds(loadAnchorCache(dir, root)[a.id].anchors), ['path:src/api/http.js']);
  const again = { rules: [{ ...a, anchors: undefined }] };
  assert.equal(attachAnchors(again, { dir, root, repo: openRepo(root) }), 0, 'from the cache');
  assert.deepEqual(kinds(again.rules[0].anchors), ['path:src/api/http.js']);
  const changed = { rules: [{ ...a, anchors: undefined, text: 'Go through src/api/other.js' }] };
  assert.equal(attachAnchors(changed, { dir, root, repo: openRepo(root) }), 1, 'a changed rule is worked out again');
  assert.equal(attachAnchors({ rules: [{ ...a, anchors: undefined, id: 'rffff' }] }, { dir, root }), 0, 'without a repo: nothing computed');
});

test('missing anchors: each kind', () => {
  const root = project();
  const r = rule('Use `fetchJson` in src/api/http.js; `npm run build`; `make lint`', { scope: { paths: ['src/**'] } });
  r.anchors = recordAnchors(openRepo(root), r);
  assert.equal(checkAnchors(openRepo(root), r, r.anchors).missing.length, 0);

  fs.writeFileSync(path.join(root, 'src/api/http.js'), 'export const getJson = 1;\n');
  fs.writeFileSync(path.join(root, 'src/ui/button.js'), 'export const Button = 1;\n');
  write(root, 'package.json', JSON.stringify({ scripts: { compile: 'x' } }));
  fs.rmSync(path.join(root, 'Makefile'));
  assert.deepEqual(kinds(checkAnchors(openRepo(root), r, r.anchors).missing), ['ident:fetchJson', 'make:lint', 'script:build']);

  fs.rmSync(path.join(root, 'src'), { recursive: true });
  assert.deepEqual(kinds(checkAnchors(openRepo(root), r, r.anchors).missing), ['glob:src/**', 'ident:fetchJson', 'make:lint', 'path:src/api/http.js', 'script:build']);
});

test("the plugin's own files and CLAUDE.md don't keep an identifier alive", () => {
  const root = project();
  const r = rule('Wrap calls in `fetchJson`'); // whole project
  r.anchors = recordAnchors(openRepo(root), r);
  assert.deepEqual(kinds(r.anchors), ['ident:fetchJson']);
  write(root, 'src/api/http.js', 'export const getJson = 1;\n');
  write(root, 'src/ui/button.js', 'export const Button = 1;\n');
  write(root, 'CLAUDE.md', '- Wrap calls in `fetchJson` [r0000]\n');
  write(root, '.claude/never-say-it-twice/ledger.json', '{"rules":[{"text":"Wrap calls in `fetchJson`"}]}');
  write(root, '.claude/rules/never-say-it-twice/x.md', 'fetchJson');
  assert.deepEqual(kinds(checkAnchors(openRepo(root), r, r.anchors).missing), ['ident:fetchJson']);
});

test('missing anchors: git failing is unknown, never missing', () => {
  const root = tmp('nsit-anc-'); // not a git repository
  const r = rule('x', { scope: { paths: ['src/**'] } });
  const res = checkAnchors(openRepo(root), r, [{ kind: 'glob', value: 'src/**' }, { kind: 'ident', value: 'fetchJson' }]);
  assert.equal(res.missing.length, 0);
  assert.equal(res.unknown.length, 2);
});

test('stale after `git mv`: git rename detection suggests the repoint, uncommitted or committed', () => {
  for (const committed of [false, true]) {
    const root = project();
    const r = rule('All HTTP calls go through `fetchJson` in src/api/http.js', { scope: { paths: ['src/**'] } });
    r.anchors = recordAnchors(openRepo(root), r);
    fs.mkdirSync(path.join(root, 'src/net'));
    git(root, 'mv', 'src/api/http.js', 'src/net/http.js');
    if (committed) git(root, 'commit', '-qm', 'move http');
    const repo = openRepo(root);
    const { missing } = checkAnchors(repo, r, r.anchors);
    assert.deepEqual(kinds(missing), ['path:src/api/http.js']);
    const sug = suggestRepoint(repo, r, missing);
    assert.deepEqual(sug.map, [{ from: 'src/api/http.js', to: 'src/net/http.js' }], `committed=${committed}`);
    assert.equal(sug.rule.text, 'All HTTP calls go through `fetchJson` in src/net/http.js');
    assert.deepEqual(sug.rule.scope.paths, ['src/**']);
  }
});

test('stale folder scope: a moved folder repoints the scope glob and the text', () => {
  const root = project();
  const r = rule('Components in src/ui use named exports', { scope: { paths: ['src/ui/**'] } });
  r.anchors = recordAnchors(openRepo(root), r);
  git(root, 'mv', 'src/ui', 'src/components');
  git(root, 'commit', '-qm', 'rename ui');
  const repo = openRepo(root);
  const { missing } = checkAnchors(repo, r, r.anchors);
  assert.deepEqual(kinds(missing), ['glob:src/ui/**', 'path:src/ui']);
  const sug = suggestRepoint(repo, r, missing);
  assert.deepEqual(sug.rule.scope.paths, ['src/components/**']);
  assert.equal(sug.rule.text, 'Components in src/components use named exports');
  assert.ok(knownRenames(repo).some(([o, n]) => o === 'src/ui/button.js' && n === 'src/components/button.js'));
});

test('no scripted repoint when a missing anchor is not a path, or git saw no move', () => {
  const root = project();
  const r = rule('Use `fetchJson` from src/api/http.js', { scope: { paths: ['src/**'] } });
  r.anchors = recordAnchors(openRepo(root), r);
  fs.rmSync(path.join(root, 'src/api/http.js'));
  const repo = openRepo(root);
  const { missing } = checkAnchors(repo, r, r.anchors);
  assert.equal(suggestRepoint(repo, r, missing), null);
  assert.equal(suggestRepoint(repo, r, [{ kind: 'ident', value: 'fetchJson' }]), null);
});

test('replacePaths: whole paths only', () => {
  const map = [{ from: 'src/api', to: 'src/net' }];
  assert.equal(replacePaths('src/api/x.js and src/apiary and lib/src/api', map), 'src/net/x.js and src/apiary and lib/src/api');
  assert.equal(replacePaths('`src/api/**`', map), '`src/net/**`');
});
