import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { candidateSentences, isTemporary, cleanDrafts, parseModelOutput, extractionRequest } from '../lib/capture.mjs';
import { emptyLedger, addRule } from '../lib/ledger.mjs';
import { addPending, loadPending, removePending, dataDir, projectKey, markTurn, takeTurn } from '../lib/pending.mjs';
import { onPrompt, onStop, callModel, NESTED_ENV } from '../lib/hooks.mjs';

const solution = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hook = (name) => path.join(solution, 'hooks', name);
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// A clean environment for hook runs: no inherited plugin, project or nesting variables.
function env(extra = {}) {
  const e = { ...process.env, ...extra };
  for (const k of ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'NSIT_PROJECT_DIR', NESTED_ENV, 'NSIT_DATA_DIR', 'NSIT_CLAUDE_BIN']) {
    if (!(k in extra)) delete e[k];
  }
  return e;
}

/** A stand-in for `claude` that records whether the nesting guard was set and prints a canned answer. */
function fakeClaude(answer, { fail = false } = {}) {
  const dir = tmp('nsit-fake-');
  const log = path.join(dir, 'nested.txt');
  const bin = path.join(dir, 'claude');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(out, JSON.stringify({ type: 'result', is_error: false, result: answer }));
  fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s' "$${NESTED_ENV}" > '${log}'\n${fail ? 'exit 1' : `cat '${out}'`}\n`);
  fs.chmodSync(bin, 0o755);
  return { bin, log };
}

const POSITIVE = [
  'Always use pnpm in this project.',
  'never commit directly to main',
  "Don't use axios, we use fetch.",
  'From now on, run the linter before committing',
  'we use tabs here',
  'Use date-fns instead of moment.',
  'please use the logger rather than console.log',
  'In this repo, tests go next to the source file.',
  'make sure to update the changelog',
  'Avoid default exports.',
  'We prefer small PRs.',
];
const NEGATIVE = [
  'Can you fix the login bug?',
  "I don't know why this test fails",
  'what does this function do',
  "Let's run the tests",
  'because the API returns 500',
  'Rename the button to Save',
];
const TEMPORARY = [
  "Don't run the tests for now.",
  'Skip the lint step just this once, never mind.',
  'while I debug, never mind the warnings',
  'Use console.log temporarily.',
  "Don't push today.",
];

test('keyword filter: rule-like prompts are candidates, ordinary ones are not', () => {
  for (const p of POSITIVE) assert.ok(candidateSentences(p).length, `missed: ${p}`);
  for (const p of NEGATIVE) assert.deepEqual(candidateSentences(p), [], `false positive: ${p}`);
});

test('keyword filter: temporary remarks are dropped, the lasting sentence next to them is kept', () => {
  for (const p of TEMPORARY) {
    assert.ok(isTemporary(p), p);
    assert.deepEqual(candidateSentences(p), [], p);
  }
  assert.deepEqual(candidateSentences('For now skip the e2e tests. Also, always use pnpm.'), ['Also, always use pnpm.']);
});

test("keyword filter: the plugin's own commands and code blocks are left alone, secrets masked", () => {
  assert.deepEqual(candidateSentences('/remember always use pnpm'), []);
  assert.deepEqual(candidateSentences('Look:\n```\n// always never\n```'), []);
  const key = 'sk-' + 'ant-' + 'a1B2c3D4e5F6g7H8i9J0kLmN';
  const [s] = candidateSentences(`Always deploy with ${key} as the key`);
  assert.ok(s && !s.includes(key) && s.includes('[removed]'));
});

test('shell fast path: lets every candidate through, and exits silently with no state for the rest', () => {
  const data = tmp('nsit-data-');
  const cwd = tmp('nsit-proj-');
  const run = (prompt, sid) =>
    spawnSync(hook('prompt.sh'), {
      input: JSON.stringify({ session_id: sid, cwd, transcript_path: '/x/never-always/t.jsonl', prompt }),
      encoding: 'utf8',
      env: env({ CLAUDE_PLUGIN_DATA: data }),
    });
  POSITIVE.forEach((p, i) => {
    const r = run(p, `pos${i}`);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '', 'marking a turn adds no context');
    assert.ok(fs.existsSync(path.join(data, 'turns', `pos${i}.json`)), `shell filter dropped: ${p}`);
  });
  [...NEGATIVE, ...TEMPORARY].forEach((p, i) => {
    const r = run(p, `neg${i}`);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.ok(!fs.existsSync(path.join(data, 'turns', `neg${i}.json`)), `marked: ${p}`);
  });
});

test('recursion guard: with NSIT_NESTED set, both hooks exit 0 at once and touch nothing', () => {
  const data = tmp('nsit-data-');
  const fake = fakeClaude('[]');
  const input = JSON.stringify({ session_id: 's1', cwd: tmp('nsit-proj-'), prompt: 'Always use pnpm.' });
  const e = env({ CLAUDE_PLUGIN_DATA: data, [NESTED_ENV]: '1', NSIT_CLAUDE_BIN: fake.bin });
  const p = spawnSync(hook('prompt.sh'), { input, encoding: 'utf8', env: e });
  assert.equal(p.status, 0);
  assert.equal(p.stdout, '');
  fs.mkdirSync(path.join(data, 'turns'));
  fs.writeFileSync(path.join(data, 'turns', 's1.json'), JSON.stringify({ root: os.tmpdir(), prompts: ['Always use pnpm.'], candidates: [] }));
  const s = spawnSync(hook('stop.sh'), { input, encoding: 'utf8', env: e });
  assert.equal(s.status, 0);
  assert.ok(!fs.existsSync(fake.log), 'the model must not be called from a nested session');
  assert.deepEqual(fs.readdirSync(data), ['turns']);
  assert.deepEqual(onStop({ session_id: 's1' }, { CLAUDE_PLUGIN_DATA: data, [NESTED_ENV]: '1' }), { code: 0 });
});

test('recursion guard: the background model call runs with NSIT_NESTED=1', () => {
  const fake = fakeClaude('[]');
  assert.equal(callModel('hello', env({ NSIT_CLAUDE_BIN: fake.bin })), '[]');
  assert.equal(fs.readFileSync(fake.log, 'utf8'), '1');
});

const draft = (text, extra = {}) => ({ text, why: '', scope: { paths: [] }, strength: 'remind', expiry: null, replaces: [], ...extra });

test('cleanDrafts: drops temporary, sensitive, duplicate and invalid drafts; keeps valid replaces only', () => {
  const ledger = emptyLedger();
  const old = addRule(ledger, { text: 'Use npm for installs.' });
  const raw = [
    draft('Use pnpm for installs, never npm.', { replaces: [old.id, 'rzzzz'], quote: 'we use pnpm here, never npm' }),
    draft('Skip the e2e tests for now.'),
    draft('Do not lint', { quote: 'just this once, do not lint' }),
    draft('Email ops at jane.doe@acme-health.com before deploys.'),
    draft('use npm for installs'),
    draft('Use pnpm for installs, never npm.'),
    draft('Name files in kebab-case.', { strength: 'nope', expiry: { kind: 'bogus' }, scope: { paths: ['src/**'] } }),
    { text: '' },
    draft('Keep handlers in ../outside', { scope: { paths: ['../outside/**'] } }),
  ];
  const out = cleanDrafts(raw, { ledger });
  assert.deepEqual(out.map((d) => d.text), ['Use pnpm for installs, never npm.', 'Name files in kebab-case.']);
  assert.deepEqual(out[0].replaces, [old.id]);
  assert.equal(out[1].strength, 'remind');
  assert.equal(out[1].expiry, null);
  assert.deepEqual(cleanDrafts([draft('Use pnpm for installs, never npm.')], { ledger, pending: out }), []);
});

test('parseModelOutput: reads a JSON array even with prose around it, otherwise nothing', () => {
  assert.equal(parseModelOutput('Here: [{"text":"Use pnpm."}] done').length, 1);
  assert.deepEqual(parseModelOutput('no rules'), []);
  assert.deepEqual(parseModelOutput('[not json'), []);
  assert.deepEqual(parseModelOutput(null), []);
});

test('extractionRequest: lists existing rules and masks what the user said', () => {
  const key = 'gh' + 'p_' + 'A'.repeat(20) + '1234567890ab';
  const req = extractionRequest({
    rules: [{ id: 'r1', text: 'Use npm.', scope: { paths: [] } }],
    prompts: [`Always use pnpm. token ${key}`],
    today: '2026-12-14',
  });
  assert.match(req, /r1 \[whole project\] Use npm\./);
  assert.ok(!req.includes(key));
});

test('pending state: numbered drafts, removal, expiry after two weeks', () => {
  const dir = tmp('nsit-data-');
  const root = '/some/project';
  const now = new Date('2026-12-14T10:00:00Z');
  const a = addPending(dir, root, [draft('Use pnpm.'), draft('Use tabs.')], { sessionId: 's1', now });
  assert.deepEqual(a.map((d) => d.pid), ['p1', 'p2']);
  const b = addPending(dir, root, [draft('Avoid default exports.')], { sessionId: 's1', now });
  assert.equal(b[0].pid, 'p3');
  assert.equal(loadPending(dir, '/other/project').drafts.length, 0, 'projects never mix');
  assert.deepEqual(removePending(dir, root, ['p2']).map((d) => d.pid), ['p2']);
  assert.deepEqual(loadPending(dir, root, { now }).drafts.map((d) => d.pid), ['p1', 'p3']);
  assert.equal(loadPending(dir, root, { now: new Date('2027-01-10T00:00:00Z') }).drafts.length, 0);
  removePending(dir, root);
  assert.ok(!fs.existsSync(path.join(dir, 'pending', `${projectKey(root)}.json`)), 'empty batch leaves no file');
});

test('pending state: a marked turn is taken once, and prompts are kept masked', () => {
  const dir = tmp('nsit-data-');
  const card = '4111 1111 1111 1111';
  markTurn(dir, 's1', { root: '/p', prompt: `Always bill card ${card}`, candidates: ['Always bill.'] });
  const turn = takeTurn(dir, 's1');
  assert.ok(!turn.prompts[0].includes(card));
  assert.equal(takeTurn(dir, 's1'), null);
});

test('pending context: offered to a session at most once, never written into the project', () => {
  const dir = tmp('nsit-data-');
  const root = tmp('nsit-proj-');
  addPending(dir, root, [draft('Use pnpm.')], { sessionId: 'old' });
  const e = { CLAUDE_PLUGIN_DATA: dir };
  const first = onPrompt({ session_id: 'new', cwd: root, prompt: 'hello' }, e);
  assert.match(first, /Use pnpm\. \[p1\]/);
  assert.ok(first.length / 4 < 150, 'within the D4 budget');
  assert.equal(onPrompt({ session_id: 'new', cwd: root, prompt: 'hello again' }, e), '');
  assert.deepEqual(fs.readdirSync(root), [], 'nothing written into the project');
});

test('stop hook end to end: captures, keeps pending, wakes Claude once; unmarked turns exit at once', () => {
  const data = tmp('nsit-data-');
  const root = tmp('nsit-proj-');
  const answer = JSON.stringify([
    { text: 'Use pnpm for installs, never npm.', why: 'one lockfile', scope: { paths: [] }, quote: 'we use pnpm, never npm' },
    { text: 'Skip the e2e tests for now.' },
  ]);
  const fake = fakeClaude(answer);
  const e = env({ CLAUDE_PLUGIN_DATA: data, NSIT_CLAUDE_BIN: fake.bin });
  const promptInput = JSON.stringify({ session_id: 'abc-1', cwd: root, prompt: 'Fix the build. We use pnpm, never npm. Skip e2e for now.' });
  assert.equal(spawnSync(hook('prompt.sh'), { input: promptInput, encoding: 'utf8', env: e }).stdout, '');

  const stopInput = JSON.stringify({ session_id: 'abc-1', cwd: root, last_assistant_message: 'Build fixed.', stop_hook_active: false });
  const s = spawnSync(hook('stop.sh'), { input: stopInput, encoding: 'utf8', env: e });
  assert.equal(s.status, 2, s.stderr);
  assert.match(s.stderr, /noted 1 rule\(s\)/);
  assert.match(s.stderr, /Use pnpm for installs, never npm\. \[p1\]/);
  assert.ok(s.stderr.length / 4 < 150, `rewake message is ${Math.ceil(s.stderr.length / 4)} tokens`);
  assert.equal(fs.readFileSync(fake.log, 'utf8'), '1');
  assert.deepEqual(loadPending(data, root).drafts.map((d) => d.text), ['Use pnpm for installs, never npm.']);
  assert.deepEqual(fs.readdirSync(root), [], 'pending drafts are written nowhere in the project');

  fs.rmSync(fake.log);
  const again = spawnSync(hook('stop.sh'), { input: stopInput, encoding: 'utf8', env: e });
  assert.equal(again.status, 0, 'the woken turn is not marked: no second offer, no loop');
  assert.ok(!fs.existsSync(fake.log));
  assert.equal(onPrompt({ session_id: 'abc-1', cwd: root, prompt: 'thanks' }, { CLAUDE_PLUGIN_DATA: data }), '', 'already offered');
});

test('fails open: missing claude, failing claude, missing data folder', () => {
  const root = tmp('nsit-proj-');
  const mark = (data) =>
    spawnSync(hook('prompt.sh'), { input: JSON.stringify({ session_id: 's', cwd: root, prompt: 'Always use pnpm.' }), env: env({ CLAUDE_PLUGIN_DATA: data }) });
  const stop = (data, bin) =>
    spawnSync(hook('stop.sh'), { input: JSON.stringify({ session_id: 's', cwd: root }), encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: data, NSIT_CLAUDE_BIN: bin }) });

  for (const bin of ['/nonexistent/claude', fakeClaude('', { fail: true }).bin, fakeClaude('garbage').bin]) {
    const data = tmp('nsit-data-');
    mark(data);
    const r = stop(data, bin);
    assert.equal(r.status, 0, bin);
    assert.equal(r.stderr, '');
    assert.ok(!fs.existsSync(path.join(data, 'pending')));
  }
  const none = spawnSync(hook('stop.sh'), { input: '{}', encoding: 'utf8', env: env() });
  assert.equal(none.status, 0);
  const bad = spawnSync(hook('prompt.sh'), { input: 'not json', encoding: 'utf8', env: env({ CLAUDE_PLUGIN_DATA: tmp('nsit-data-') }) });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
});

test('dataDir: hooks use CLAUDE_PLUGIN_DATA; nsit finds the plugin folder holding this project', () => {
  assert.equal(dataDir({ env: { CLAUDE_PLUGIN_DATA: '/x' } }), '/x');
  const config = tmp('nsit-config-');
  const base = path.join(config, 'plugins', 'data');
  for (const n of ['never-say-it-twice-inline', 'never-say-it-twice-market', 'other-plugin']) fs.mkdirSync(path.join(base, n), { recursive: true });
  addPending(path.join(base, 'never-say-it-twice-market'), '/proj', [draft('Use pnpm.')]);
  assert.equal(dataDir({ env: { CLAUDE_CONFIG_DIR: config }, root: '/proj' }), path.join(base, 'never-say-it-twice-market'));
  assert.equal(dataDir({ env: { CLAUDE_CONFIG_DIR: tmp('nsit-empty-') } }), null);
});
