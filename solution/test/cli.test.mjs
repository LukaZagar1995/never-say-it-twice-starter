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
