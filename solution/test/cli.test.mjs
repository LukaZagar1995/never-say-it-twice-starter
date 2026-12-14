import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const nsit = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nsit');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-cli-'));
  const g = (...a) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q', '-b', 'feat/APP-7-login');
  g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  return root;
}

const run = (root, args, input) =>
  spawnSync(nsit, args, { cwd: root, input, encoding: 'utf8', env: { ...process.env, NSIT_PROJECT_DIR: '' } });

test('add, list, forget round trip in a git project', () => {
  const root = project();
  const add = run(root, ['add'], JSON.stringify({ text: "Use fetch; don't add axios.", why: 'bundle size', scope: { paths: ['src/api/**'] } }));
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /📌 Remembered \[r[0-9a-f]{4}\] for src\/api\/\*\*: Use fetch; don't add axios\./);

  const ledger = JSON.parse(fs.readFileSync(path.join(root, '.claude/never-say-it-twice/ledger.json'), 'utf8'));
  const rule = ledger.rules[0];
  assert.equal(rule.origin.branch, 'feat/APP-7-login');
  assert.equal(rule.origin.ticket, 'APP-7');
  assert.match(rule.origin.commit, /^[0-9a-f]{7,}$/);

  const list = run(root, ['list']);
  assert.match(list.stdout, /src\/api\/\*\* \(loaded with matching files\)/);
  assert.match(list.stdout, /why: bundle size/);
  assert.match(list.stdout, /from: user · \d{4}-\d{2}-\d{2} · feat\/APP-7-login@[0-9a-f]+ · APP-7/);

  const forget = run(root, ['forget', rule.id, '--reason', 'we moved to ky']);
  assert.equal(forget.status, 0, forget.stderr);
  assert.match(run(root, ['list']).stdout, /No rules yet/);
  assert.match(run(root, ['list', '--all']).stdout, /\[retired\]/);
});

test('dry run shows the rule and writes nothing', () => {
  const root = project();
  const r = run(root, ['add', '--dry-run', '--json', JSON.stringify({ text: 'Use pnpm.' })]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Would remember: - Use pnpm\./);
  assert.ok(!fs.existsSync(path.join(root, '.claude')));
  assert.ok(!fs.existsSync(path.join(root, 'CLAUDE.md')));
});

test('refuses secrets with exit code 2 and never echoes them', () => {
  const root = project();
  const secret = 'gh' + 'p_' + 'B'.repeat(24) + '0123456789cd';
  const r = run(root, ['add'], JSON.stringify({ text: `Deploy with ${secret}` }));
  assert.equal(r.status, 2);
  assert.ok(!r.stderr.includes(secret) && !r.stdout.includes(secret));
  assert.ok(!fs.existsSync(path.join(root, '.claude')));
});

test('bad JSON is an error, not a crash', () => {
  const r = run(project(), ['add'], 'not json');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /needs the rule as JSON/);
});

test('pending: list, approve some, discard the rest; discard writes nothing', async () => {
  const { addPending } = await import('../lib/pending.mjs');
  const root = project();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-data-'));
  const run2 = (args) =>
    spawnSync(nsit, ['pending', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, NSIT_PROJECT_DIR: '', CLAUDE_PLUGIN_DATA: data } });
  const old = run(root, ['add'], JSON.stringify({ text: 'Use npm.' }));
  const oldId = /\[(r[0-9a-f]{4})\]/.exec(old.stdout)[1];
  const d = (text, extra = {}) => ({ text, why: '', scope: { paths: [] }, strength: 'remind', expiry: null, replaces: [], ...extra });
  addPending(data, root, [
    d('Use pnpm, never npm.', { why: 'one lockfile', replaces: [oldId], quote: 'we use pnpm, never npm' }),
    d('Use tabs.'),
    d('Avoid default exports.', { scope: { paths: ['src/**'] } }),
  ]);

  const list = run2(['list']);
  assert.match(list.stdout, /3 rule\(s\) captured/);
  assert.match(list.stdout, new RegExp(`replaces \\[${oldId}\\]: Use npm\\.`));
  assert.match(list.stdout, /from: "we use pnpm, never npm"/);

  const approve = run2(['approve', 'p1', 'p3']);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /📌 Remembered \[r[0-9a-f]{4}\] for whole project: Use pnpm, never npm\./);
  assert.match(approve.stdout, new RegExp(`Replaced \\[${oldId}\\]`));
  const ledger = JSON.parse(fs.readFileSync(path.join(root, '.claude/never-say-it-twice/ledger.json'), 'utf8'));
  const saved = ledger.rules.find((r) => r.text === 'Use pnpm, never npm.');
  assert.equal(saved.origin.via, 'capture');
  assert.equal(saved.origin.role, 'user');
  assert.ok(!('quote' in saved), 'the quote stays local');
  assert.match(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), /Use pnpm, never npm\./);

  assert.equal(run2(['approve', 'p9']).status, 1);
  const before = fs.readFileSync(path.join(root, '.claude/never-say-it-twice/ledger.json'), 'utf8');
  const discard = run2(['discard']);
  assert.match(discard.stdout, /Discarded 1 captured rule\(s\); nothing was written/);
  assert.equal(fs.readFileSync(path.join(root, '.claude/never-say-it-twice/ledger.json'), 'utf8'), before);
  assert.match(run2(["list"]).stdout, /Nothing is waiting for approval/);
});
