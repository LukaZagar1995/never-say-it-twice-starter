// Slice 4 end to end: hooks/session.sh at session start, the batch flows (repoint / rewrite / expire / keep),
// the stale check at commit time, the token budget and failing open. Real throwaway git repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emptyLedger, addRule, saveLedger, loadLedger } from '../lib/ledger.mjs';
import { renderAll } from '../lib/render.mjs';
import { openRepo } from '../lib/repo.mjs';
import { recordAnchors, cacheAnchors, loadAnchorCache } from '../lib/anchors.mjs';
import { loadPending } from '../lib/pending.mjs';
import { onSessionStart } from '../lib/session.mjs';
import { draftRewrites, parseRewrite } from '../lib/redraft.mjs';
import { NESTED_ENV } from '../lib/model.mjs';

const solution = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const CLEAN = ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'NSIT_PROJECT_DIR', NESTED_ENV, 'NSIT_DATA_DIR', 'NSIT_CLAUDE_BIN', 'NSIT_ROOT', 'NSIT_NO_MODEL'];
function env(extra = {}) {
  const e = { ...process.env, ...GIT_ID, ...extra };
  for (const k of CLEAN) if (!(k in extra)) delete e[k];
  return e;
}
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (root, f, c) => {
  fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
  fs.writeFileSync(path.join(root, f), c);
};

const HTTP = { text: 'All HTTP calls go through `fetchJson` in src/api/http.js', scope: { paths: ['src/**'] } };
const LEGACY = { text: 'Leave src/legacy alone', scope: { paths: ['src/legacy/**'] }, expiry: { kind: 'branch-merged', branch: 'redesign' } };
const REVISIT = { text: 'Use the young `zod` schemas for input', expiry: { kind: 'revisit', date: '2026-10-01' } };

/** A git project whose ledger holds these rules, saved the way `nsit add` saves them (anchors recorded). */
function project(rules = [HTTP], { anchors = true } = {}) {
  const root = tmp('nsit-ss-');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/api/http.js', 'export async function fetchJson(u) { return (await fetch(u)).json(); }\n');
  write(root, 'src/legacy/old.js', 'export const old = 1;\n');
  write(root, 'src/schema.js', 'import { z } from "zod"; export const zod = z;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  const ledger = emptyLedger();
  const data = tmp('nsit-data-');
  const head = git(root, 'rev-parse', '--short', 'HEAD');
  const ids = rules.map((r) => {
    const rule = addRule(ledger, r, { git: { branch: 'main', commit: head } });
    if (anchors) cacheAnchors(data, root, rule, recordAnchors(openRepo(root), rule));
    return rule.id;
  });
  saveLedger(root, ledger);
  renderAll(root, ledger);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'rules');
  return { root, ids, data };
}

function start(p, { sid = 's1', extra = {}, PATH } = {}) {
  const r = spawnSync(path.join(solution, 'hooks', 'session.sh'), [], {
    input: JSON.stringify({ session_id: sid, cwd: p.root, hook_event_name: 'SessionStart', source: 'startup' }),
    encoding: 'utf8',
    cwd: p.root,
    env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root, NSIT_NO_MODEL: '1', ...(PATH ? { PATH } : {}), ...extra }),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

const nsit = (p, args, input) => {
  const r = spawnSync(path.join(solution, 'bin', 'nsit'), args, { cwd: p.root, input, encoding: 'utf8', env: env({ NSIT_DATA_DIR: p.data }) });
  return { ...r, out: r.stdout + r.stderr };
};
const rule = (p, id) => loadLedger(p.root).rules.find((r) => r.id === id);
const tokens = (s) => Math.ceil(s.length / 4);

function mergeRedesign(root) {
  git(root, 'checkout', '-qb', 'redesign');
  write(root, 'src/new/index.js', 'export const v2 = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'redesign');
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--no-ff', 'redesign', '-m', "Merge branch 'redesign'");
}

test('nothing expired, stale or due: no context at all (0 tokens), nothing written', () => {
  const p = project([HTTP, LEGACY]);
  assert.equal(start(p), '');
  assert.equal(git(p.root, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(p.data, 'pending')), false);
});

test('expiry is automatic: merged branch -> rule expired with history, files regenerated, one-line notice', () => {
  const p = project([HTTP, LEGACY]);
  const scopedBefore = fs.readdirSync(path.join(p.root, '.claude/rules/never-say-it-twice'));
  assert.equal(scopedBefore.length, 2);
  mergeRedesign(p.root);
  const ledgerBefore = fs.readFileSync(path.join(p.root, '.claude/never-say-it-twice/ledger.json'), 'utf8');
  const ctx = start(p);
  // P6: session start never rewrites the ledger. The expiry is one added event file.
  assert.equal(fs.readFileSync(path.join(p.root, '.claude/never-say-it-twice/ledger.json'), 'utf8'), ledgerBefore);
  assert.match(fs.readdirSync(path.join(p.root, '.claude/never-say-it-twice/events')).join(), new RegExp(`-${p.ids[1]}-expired-[0-9a-f]{6}\\.json$`));
  assert.match(ctx, new RegExp(`rule ${p.ids[1]} "Leave src/legacy alone" expired \\(redesign is merged into main\\)\\. It no longer applies\\.`));
  assert.match(ctx, /a copy loaded earlier this session is out of date/);
  assert.ok(tokens(ctx) < 80, `${tokens(ctx)} tokens`);
  const r = rule(p, p.ids[1]);
  assert.equal(r.status, 'expired');
  assert.deepEqual(r.history.map((h) => h.event), ['created', 'expired']);
  assert.match(r.history[1].reason, /expiry condition met: redesign is merged into main/);
  const files = fs.readdirSync(path.join(p.root, '.claude/rules/never-say-it-twice'));
  assert.equal(files.length, 1, 'the legacy rule file is gone');
  assert.ok(!fs.readFileSync(path.join(p.root, '.claude/rules/never-say-it-twice', files[0]), 'utf8').includes('legacy'));
  assert.equal(start(p, { sid: 's2' }), '', 'told once: it is expired now');
});

test('expiry when unsure: branch not found / a fresh branch with no commits -> nothing expires', () => {
  const p = project([LEGACY]);
  assert.equal(start(p), '');
  git(p.root, 'branch', 'redesign');
  assert.equal(start(p, { sid: 's2' }), '');
  assert.equal(rule(p, p.ids[0]).status, 'active');
});

test('revisit date reached: offered in the batch as keep / change / expire; Approve keeps it', () => {
  const p = project([REVISIT]);
  const ctx = start(p);
  assert.match(ctx, /Rules to revisit: still valid\? keep \/ change \/ expire\./);
  assert.match(ctx, new RegExp(`rule ${p.ids[0]} .*revisit date 2026-10-01 reached\\. Approve keeps it\\. \\[d1\\]`));
  assert.equal(rule(p, p.ids[0]).status, 'active', 'a revisit is not an expiry');
  assert.equal(start(p), '', 'offered once per session');
  const list = nsit(p, ['pending', 'list']);
  assert.match(list.out, /\[d1\] .*Use the young `zod` schemas/);
  const ok = nsit(p, ['pending', 'approve']);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /Kept \[r[0-9a-f]{8}\].*no more reminder/);
  const r = rule(p, p.ids[0]);
  assert.equal(r.revisitedOn, new Date().toISOString().slice(0, 10), 'a revisited event, the rule line unchanged');
  assert.equal(r.history.at(-1).event, 'revisited');
  assert.equal(start(p, { sid: 's3' }), '', 'not offered again');
});

test('revisit: change (rewrite) and expire through the batch', () => {
  const p = project([REVISIT]);
  start(p);
  const changed = nsit(p, ['pending', 'rewrite', 'd1', '--json', JSON.stringify({ text: 'Validate all input with zod schemas' })]);
  assert.equal(changed.status, 0, changed.out);
  const ledger = loadLedger(p.root);
  const now = ledger.rules.find((r) => r.status === 'active');
  assert.equal(rule(p, p.ids[0]).status, 'replaced');
  assert.equal(now.text, 'Validate all input with zod schemas');
  assert.equal(now.expiry, null, 'a changed revisited rule drops the reminder');
  assert.equal(now.origin.via, 'revisit');

  const q = project([REVISIT]);
  start(q);
  assert.equal(nsit(q, ['pending', 'expire', 'd1']).status, 0);
  assert.equal(rule(q, q.ids[0]).status, 'expired');
  assert.equal(loadPending(q.data, q.root).revisits.length, 0);
});

test('stale after git mv: flagged with a repoint, applied on Approve as a replacing rule', () => {
  const p = project([HTTP]);
  fs.mkdirSync(path.join(p.root, 'src/net'));
  git(p.root, 'mv', 'src/api/http.js', 'src/net/http.js');
  git(p.root, 'commit', '-qm', 'move http');
  const ctx = start(p);
  assert.match(ctx, /Stale rules \(they name code that moved or went away\): repoint \/ rewrite \/ expire\?/);
  assert.match(ctx, /src\/api\/http\.js is gone\. Approve repoints it \(src\/api\/http\.js → src\/net\/http\.js\)\. \[s1\]/);
  assert.ok(tokens(ctx) <= 300, `${tokens(ctx)} tokens`);

  const ok = nsit(p, ['pending', 'approve']);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /Replaced \[r[0-9a-f]{8}\] with \[r[0-9a-f]{8}\]/);
  const old = rule(p, p.ids[0]);
  const now = loadLedger(p.root).rules.find((r) => r.status === 'active');
  assert.equal(old.status, 'replaced');
  assert.equal(now.text, 'All HTTP calls go through `fetchJson` in src/net/http.js');
  assert.equal(now.origin.via, 'stale');
  assert.deepEqual(now.history.map((h) => h.event), ['created', `replaces ${old.id}`]);
  assert.ok(loadAnchorCache(p.data, p.root)[now.id].anchors.some((a) => a.kind === 'path' && a.value === 'src/net/http.js'));
  assert.equal(loadPending(p.data, p.root).stale.length, 0);
  assert.equal(start(p, { sid: 's2' }), '', 'no longer stale');
});

test('stale: explicit repoint, expire, and Don\'t do anything (not offered again)', () => {
  const p = project([HTTP]);
  fs.rmSync(path.join(p.root, 'src/api/http.js'));
  write(p.root, 'src/lib/request.js', 'export async function fetchJson() {}\n');
  start(p);
  assert.match(nsit(p, ['pending', 'list']).out, /no suggestion: choose repoint <from=to>, rewrite or expire/);
  const approve = nsit(p, ['pending', 'approve']);
  assert.match(approve.out, /Not changed \[s1\]: no suggestion/);
  assert.equal(rule(p, p.ids[0]).status, 'active', 'Approve never guesses');
  const rp = nsit(p, ['pending', 'repoint', 's1', 'src/api/http.js=src/lib/request.js']);
  assert.equal(rp.status, 0, rp.out);
  assert.equal(loadLedger(p.root).rules.find((r) => r.status === 'active').text, 'All HTTP calls go through `fetchJson` in src/lib/request.js');

  const q = project([HTTP]);
  fs.rmSync(path.join(q.root, 'src/api'), { recursive: true });
  start(q);
  assert.equal(nsit(q, ['pending', 'expire', 's1']).status, 0);
  const r = rule(q, q.ids[0]);
  assert.equal(r.status, 'expired');
  assert.match(r.history.at(-1).reason, /stale: .*expired by the user through the batch/);

  const d = project([HTTP]);
  fs.rmSync(path.join(d.root, 'src/api'), { recursive: true });
  start(d);
  assert.match(nsit(d, ['pending', 'discard']).out, /not offered again for 14 days/);
  assert.equal(start(d, { sid: 's2' }), '');
  assert.equal(rule(d, d.ids[0]).status, 'active', 'nothing silently changed');
});

test('stale identifier: a background model draft becomes the rewrite Approve applies', () => {
  const p = project([HTTP]);
  write(p.root, 'src/api/http.js', 'export async function getJson(u) { return (await fetch(u)).json(); }\n');
  let spawned = null;
  const ctx = onSessionStart({ session_id: 's1', cwd: p.root }, env({ CLAUDE_PLUGIN_DATA: p.data, NSIT_ROOT: p.root }), {
    spawnDraft: (root, dir, ids) => (spawned = { root, dir, ids }),
  });
  assert.deepEqual(spawned && spawned.ids, ['s1'], 'drafting is started in the background, not awaited');
  assert.match(ctx, /`fetchJson` is no longer in its files\. a rewrite is being drafted; needs a choice\. \[s1\]/);

  let request = '';
  draftRewrites(p.root, p.data, ['s1'], {
    model: (req) => {
      request = req;
      return '{"text": "All HTTP calls go through `getJson` in src/api/http.js", "scope": {"paths": ["src/**"]}}';
    },
  });
  assert.match(request, /No longer found: `fetchJson` is no longer in its files/);
  assert.match(request, /- src\/api\/http\.js/);
  const item = loadPending(p.data, p.root).stale[0];
  assert.equal(item.drafting, null);
  assert.equal(item.suggestion.action, 'rewrite');
  const ok = nsit(p, ['pending', 'approve', 's1']);
  assert.equal(ok.status, 0, ok.out);
  assert.equal(loadLedger(p.root).rules.find((r) => r.status === 'active').text, 'All HTTP calls go through `getJson` in src/api/http.js');
});

test('rewrite drafts: garbled, empty or sensitive model answers leave no suggestion', () => {
  const p = project([HTTP]);
  const ledger = loadLedger(p.root);
  const r = ledger.rules[0];
  for (const bad of ['no json here', '{"text": ""}', '{"text": "Email alice@acme-corp.io before deploys"}', null]) {
    assert.equal(parseRewrite(bad, r, ledger), null, String(bad));
  }
});

test('the user rewrites a stale rule by hand', () => {
  const p = project([HTTP]);
  fs.rmSync(path.join(p.root, 'src/api'), { recursive: true });
  start(p);
  const rw = nsit(p, ['pending', 'rewrite', 's1'], JSON.stringify({ text: 'Use the platform fetch with a timeout' }));
  assert.equal(rw.status, 0, rw.out);
  const old = rule(p, p.ids[0]);
  const now = loadLedger(p.root).rules.find((r) => r.status === 'active');
  assert.equal(old.status, 'replaced');
  assert.equal(now.text, 'Use the platform fetch with a timeout');
  assert.deepEqual(now.scope.paths, ['src/**'], 'unspecified fields come from the old rule');
});

test('anchors for a rule saved elsewhere: worked out at session start into the local cache, then stale like the rest', () => {
  const p = project([HTTP], { anchors: false });
  assert.equal(loadAnchorCache(p.data, p.root)[p.ids[0]], undefined);
  assert.equal(start(p), '');
  assert.equal(git(p.root, 'status', '--porcelain'), '', 'nothing committed was written');
  assert.ok(loadAnchorCache(p.data, p.root)[p.ids[0]].anchors.some((a) => a.value === 'src/api/http.js'));
  fs.rmSync(path.join(p.root, 'src/api/http.js'));
  assert.match(start(p, { sid: 's2' }), /\[s1\]/);
});

test('budget: several expired, stale and due rules stay within ~300 tokens', () => {
  const many = [];
  for (let i = 0; i < 6; i++) many.push({ ...LEGACY, text: `Leave src/legacy part ${i} alone until the redesign lands, it is being rewritten` });
  for (let i = 0; i < 6; i++) many.push({ ...HTTP, text: `${HTTP.text}, rule number ${i} with some more words to make it long` });
  for (let i = 0; i < 6; i++) many.push({ ...REVISIT, text: `${REVISIT.text} number ${i}, a young library` });
  const p = project(many);
  mergeRedesign(p.root);
  fs.rmSync(path.join(p.root, 'src/api'), { recursive: true });
  const ctx = start(p);
  assert.match(ctx, /…and \d more expired \(nsit list --all\)/);
  assert.match(ctx, /…and \d more \(nsit pending list\)/);
  assert.ok(tokens(ctx) <= 300, `${tokens(ctx)} tokens`);
});

test('checkpoint: a commit that moves a file a rule names puts a repoint in the batch and tells Claude', () => {
  const p = project([HTTP]);
  fs.mkdirSync(path.join(p.root, 'src/net'));
  git(p.root, 'mv', 'src/api/http.js', 'src/net/http.js');
  const r = spawnSync(path.join(solution, 'hooks', 'pretool.sh'), ['bash'], {
    input: JSON.stringify({ session_id: 's1', cwd: p.root, tool_name: 'Bash', tool_input: { command: 'git commit -m "move http"' } }),
    encoding: 'utf8',
    cwd: p.root,
    env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root }),
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, undefined, 'never blocks');
  assert.match(out.additionalContext, /this commit leaves rule r[0-9a-f]{8} stale \(src\/api\/http\.js is gone\)\. It waits in the approval batch as s1 with a repoint to src\/net\/http\.js/);
  assert.equal(loadPending(p.data, p.root).stale[0].suggestion.action, 'repoint');
  // Session start finds the same thing: not added twice.
  git(p.root, 'commit', '-qm', 'move http');
  start(p);
  assert.equal(loadPending(p.data, p.root).stale.length, 1);
});

test('checkpoint: ordinary commands never start Node; a commit with no move or delete adds nothing', () => {
  const p = project([HTTP]);
  const bin = tmp('nsit-bin-');
  const log = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho x >> '${log}'\nexec '${process.execPath}' "$@"\n`);
  fs.chmodSync(path.join(bin, 'node'), 0o755);
  const pre = (command) =>
    spawnSync(path.join(solution, 'hooks', 'pretool.sh'), ['bash'], {
      input: JSON.stringify({ session_id: 's1', cwd: p.root, tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
      cwd: p.root,
      env: env({ CLAUDE_PLUGIN_DATA: p.data, CLAUDE_PROJECT_DIR: p.root, PATH: `${bin}:${process.env.PATH}` }),
    }).stdout;
  pre('git status'); // first call writes the fast-path cache
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  const before = calls();
  for (const c of ['ls -la', 'git status', 'pnpm add lodash', 'cat src/api/http.js']) assert.equal(pre(c), '');
  assert.equal(calls(), before, 'no Node for ordinary commands');
  write(p.root, 'src/x.js', 'export const x = 1;\n');
  git(p.root, 'add', '-A');
  assert.equal(pre('git commit -m x'), '');
  assert.equal(calls(), before + 1, 'a commit is worth a look once a rule names paths');
});

test('fails open: no data folder, nested run, no node, broken ledger, not a git repository', () => {
  const p = project([HTTP, LEGACY]);
  mergeRedesign(p.root);
  assert.equal(start(p, { extra: { [NESTED_ENV]: '1' } }), '');
  const noData = spawnSync(path.join(solution, 'hooks', 'session.sh'), [], { input: '{}', encoding: 'utf8', cwd: p.root, env: env({ CLAUDE_PROJECT_DIR: p.root }) });
  assert.equal(noData.status, 0);
  assert.equal(noData.stdout, '');
  const bin = tmp('nsit-bin-');
  for (const b of ['sh', 'grep', 'git']) fs.symlinkSync(execFileSync('sh', ['-c', `command -v ${b}`], { encoding: 'utf8' }).trim(), path.join(bin, b));
  assert.equal(start(p, { PATH: bin }), '', 'no node');
  assert.equal(rule(p, p.ids[1]).status, 'active', 'nothing happened without node');

  fs.writeFileSync(path.join(p.root, '.claude/never-say-it-twice/ledger.json'), '{ "status": "active", broken');
  assert.equal(start(p), '');

  const plain = tmp('nsit-plain-');
  const ledger = emptyLedger();
  addRule(ledger, LEGACY);
  addRule(ledger, HTTP);
  saveLedger(plain, ledger);
  assert.equal(start({ root: plain, data: tmp('nsit-data-') }), '', 'no git: unsure, nothing expires or goes stale');
  assert.equal(loadLedger(plain).rules[0].status, 'active');
});
