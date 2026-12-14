import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyLedger, addRule, forgetRule, activeRules, saveLedger, loadLedger } from '../lib/ledger.mjs';
import { renderAll, applyClaudeBlock, claudeBlock, START, END, RULES_DIR_REL } from '../lib/render.mjs';

const now = new Date('2026-12-14T12:00:00Z');
const git = { branch: 'feat/APP-42-checkout', commit: 'dea90b7', ticket: 'APP-42' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-'));

test('addRule records who, when, why and where it came from', () => {
  const l = emptyLedger();
  const r = addRule(l, { text: ' Use  fetch, not axios. ', why: 'smaller bundle' }, { now, git });
  assert.equal(r.text, 'Use fetch, not axios.');
  assert.deepEqual(r.origin, { role: 'user', via: 'remember', date: '2026-12-14', branch: 'feat/APP-42-checkout', commit: 'dea90b7', ticket: 'APP-42' });
  assert.deepEqual(r.scope.paths, []);
  assert.equal(r.status, 'active');
});

test('addRule validates input and changes nothing when it refuses', () => {
  const l = emptyLedger();
  assert.throws(() => addRule(l, { text: '' }, { now }));
  assert.throws(() => addRule(l, { text: 'x', strength: 'maybe' }, { now }));
  assert.throws(() => addRule(l, { text: 'x', scope: { paths: ['../outside/**'] } }, { now }));
  assert.throws(() => addRule(l, { text: 'x', expiry: { kind: 'someday' } }, { now }));
  assert.throws(() => addRule(l, { text: 'x', expiry: { kind: 'revisit', date: 'in two months' } }, { now }));
  assert.throws(() => addRule(l, { text: 'Ask ' + 'jane.doe' + '@acme.io' }, { now }));
  assert.equal(l.rules.length, 0);
});

test('replacing a rule retires the old one, so the two never both apply', () => {
  const l = emptyLedger();
  const old = addRule(l, { text: 'Use axios for HTTP.' }, { now });
  const nu = addRule(l, { text: 'Use fetch for HTTP; never axios.', replaces: [old.id] }, { now });
  assert.equal(old.status, 'replaced');
  assert.equal(old.replacedBy, nu.id);
  assert.deepEqual(activeRules(l).map((r) => r.id), [nu.id]);
  assert.throws(() => addRule(l, { text: 'again', replaces: [old.id] }, { now }));
});

test('forgetRule keeps history but removes the rule from the active set', () => {
  const l = emptyLedger();
  const r = addRule(l, { text: 'Use tabs.' }, { now });
  forgetRule(l, r.id, { reason: 'team moved to prettier defaults', now });
  assert.equal(r.status, 'retired');
  assert.equal(activeRules(l).length, 0);
  assert.equal(l.rules.length, 1);
  assert.throws(() => forgetRule(l, r.id, { now }));
});

test('applyClaudeBlock leaves the user\'s own text alone', () => {
  const own = '# My project\n\nHand-written notes.\n';
  const block = claudeBlock([{ id: 'r1', text: 'Use fetch.', why: '', strength: 'remind' }]);
  const added = applyClaudeBlock(own, block);
  assert.ok(added.startsWith(own.trimEnd()));
  assert.ok(added.includes(START) && added.includes(END));
  const replaced = applyClaudeBlock(added, claudeBlock([{ id: 'r2', text: 'Use ky.', why: '', strength: 'remind' }]));
  assert.ok(replaced.includes('Use ky.') && !replaced.includes('Use fetch.'));
  assert.equal(replaced.split(START).length, 2, 'exactly one block');
  assert.equal(applyClaudeBlock(replaced, ''), own);
});

test('renderAll writes whole-project rules to CLAUDE.md and scoped rules to path-scoped files', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Notes\n');
  const l = emptyLedger();
  addRule(l, { text: 'Use pnpm.', why: 'lockfile is pnpm' }, { now });
  const api = addRule(l, { text: 'Validate input with zod.', scope: { paths: ['src/api/**'] } }, { now });
  addRule(l, { text: 'Return typed errors.', scope: { paths: ['src/api/**'] } }, { now });
  addRule(l, { text: 'No inline styles.', scope: { paths: ['src/ui/**', 'app/**/*.tsx'] }, strength: 'block' }, { now });
  saveLedger(root, l);

  const summary = renderAll(root, loadLedger(root));
  assert.equal(summary.projectRules, 1);
  assert.equal(summary.scopedRules, 3);
  assert.equal(summary.scopedFiles, 2);
  assert.ok(summary.alwaysLoadedTokens < 100);

  const md = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
  assert.ok(md.startsWith('# Notes\n'));
  assert.ok(md.includes('Use pnpm. (why: lockfile is pnpm)'));
  assert.ok(!md.includes('zod'), 'scoped rules stay out of CLAUDE.md');

  const dir = path.join(root, RULES_DIR_REL);
  const files = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  const apiFile = files.find((c) => c.includes('zod'));
  assert.ok(apiFile.startsWith('---\npaths:\n  - "src/api/**"\n---'));
  assert.ok(apiFile.includes('Return typed errors.'));
  assert.ok(files.some((c) => c.includes('No inline styles. Hard rule.')));

  // Forgetting the scoped rules removes their file; forgetting the last rule removes the block.
  const l2 = loadLedger(root);
  for (const r of activeRules(l2).filter((r) => r.scope.paths.length)) forgetRule(l2, r.id, { now });
  renderAll(root, l2);
  assert.ok(!fs.existsSync(dir));
  for (const r of activeRules(l2)) forgetRule(l2, r.id, { now });
  renderAll(root, l2);
  assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '# Notes\n');
  assert.ok(api.id.startsWith('r'));
});

test('renderAll creates CLAUDE.md when missing and removes it again when it only held our block', () => {
  const root = tmp();
  const l = emptyLedger();
  const r = addRule(l, { text: 'Use pnpm.' }, { now });
  renderAll(root, l);
  assert.ok(fs.existsSync(path.join(root, 'CLAUDE.md')));
  forgetRule(l, r.id, { now });
  renderAll(root, l);
  assert.ok(!fs.existsSync(path.join(root, 'CLAUDE.md')));
});
