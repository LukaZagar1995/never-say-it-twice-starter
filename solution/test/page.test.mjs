import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emptyLedger, addRule, forgetRule, expireRule, cleanSessionId } from '../lib/ledger.mjs';
import { buildPage, pageModel, ruleState, esc, pagePath, STATES, SESSION_START_BUDGET } from '../lib/page.mjs';
import { addPending, addItems, addViolations } from '../lib/pending.mjs';

const nsit = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nsit');
const NOW = new Date('2026-12-14T10:00:00Z');
const SID = '3f2c9a10-7b4e-4c1d-9e2f-0a1b2c3d4e5f';

/** A ledger with a rule in every lifecycle state, plus the batch that makes two of them stale / revisit due. */
function everyState() {
  const l = emptyLedger();
  const git = { branch: 'feat/APP-9-cart', commit: 'abc1234', ticket: 'APP-9', session: SID };
  const active = addRule(l, { text: 'Use the logger, never console.log', why: 'logs are collected', scope: { paths: ['src/**'] }, check: { kind: 'forbid-pattern', pattern: 'console\\.log\\(' } }, { now: NOW, git });
  const stale = addRule(l, { text: 'All HTTP goes through fetchJson in src/api/http.js', scope: { paths: ['src/**'] } }, { now: NOW });
  const due = addRule(l, { text: 'Validate input with zod', expiry: { kind: 'revisit', date: '2026-12-01' } }, { now: NOW });
  const expired = addRule(l, { text: 'Leave src/legacy alone', expiry: { kind: 'branch-merged', branch: 'redesign' } }, { now: NOW });
  expireRule(l, expired.id, { reason: 'expiry condition met: redesign was merged', now: NOW });
  const old = addRule(l, { text: 'Prefer default exports' }, { now: NOW });
  const neu = addRule(l, { text: 'Prefer named exports', replaces: [old.id], strength: 'block' }, { now: NOW });
  const retired = addRule(l, { text: 'Use tabs' }, { now: NOW });
  forgetRule(l, retired.id, { reason: 'prettier decides', now: NOW });
  active.violations = 2;
  active.history.push({ date: '2026-12-10', event: 'violated', checkpoint: 'commit', where: 'src/a.js:3' });
  const pending = { stale: [{ id: 's1', ruleId: stale.id, missing: [{ kind: 'path', value: 'src/api/http.js' }] }], revisits: [] };
  return { l, ids: { active: active.id, stale: stale.id, due: due.id, expired: expired.id, replaced: old.id, neu: neu.id, retired: retired.id }, pending };
}

test('ruleState: active, revisit due (batch or date passed), stale, expired, replaced, retired', () => {
  const { l, ids, pending } = everyState();
  const state = (id, p = pending) => ruleState(l.rules.find((r) => r.id === id), { ...p, today: '2026-12-14' });
  assert.equal(state(ids.active), 'active');
  assert.equal(state(ids.stale), 'stale');
  assert.equal(state(ids.due), 'revisit-due');
  assert.equal(state(ids.neu, { revisits: [{ ruleId: ids.neu }] }), 'revisit-due');
  assert.equal(state(ids.expired), 'expired');
  assert.equal(state(ids.replaced), 'replaced');
  assert.equal(state(ids.retired), 'retired');
});

test('the page shows every lifecycle state, with icon and label, and counts them', () => {
  const { l, pending } = everyState();
  const html = buildPage(l, { pending, now: NOW });
  for (const state of Object.keys(STATES)) {
    assert.match(html, new RegExp(`data-state="${state}"`), state);
    assert.ok(html.includes(STATES[state].label), STATES[state].label);
  }
  const m = pageModel(l, { pending, now: NOW });
  assert.deepEqual(m.counts, { active: 2, 'revisit-due': 1, stale: 1, expired: 1, replaced: 1, retired: 1 });
  assert.equal(m.live.length, 4, 'the diagram shows rules in force only');
});

test('rule text is data: escaped everywhere, secrets masked, never markup', () => {
  const l = emptyLedger();
  const evil = addRule(l, { text: 'Never <script>alert(1)</script> or "quotes" & \'ticks\' </title>', why: '<img src=x onerror=alert(1)>', scope: { paths: ['src/<b>/**'] } }, { now: NOW, git: { branch: 'feat/"><svg onload=alert(1)>' } });
  // A secret that got into a ledger by hand (the write path would refuse it) is still masked on the page.
  const token = 'gh' + 'p_' + 'A'.repeat(24) + '0123456789ab';
  l.rules.push({ ...structuredClone(evil), id: 'rbeef', text: `Deploy with ${token}`, history: [{ date: '2026-12-14', event: `created with ${token}` }] });
  const html = buildPage(l, { now: NOW, project: '<proj>' });
  const body = html.slice(html.indexOf('<body>'), html.lastIndexOf('<script>'));
  assert.ok(!body.includes('<script>alert'), 'no live script tag from data');
  assert.ok(!/<img|<svg [^>]*onload|src\/<b>/i.test(body), "no element from data");
  assert.ok(body.includes('src/&lt;b&gt;/**'), 'the scope is shown, escaped');
  assert.ok(!/<svg onload/.test(html) && html.includes('&quot;&gt;&lt;svg onload'), 'attribute values cannot be closed from data');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;proj&gt;'));
  assert.ok(!html.includes(token), 'secret never reaches the page');
  assert.ok(html.includes('[removed]'));
  assert.equal(esc('a<b>"c\'&:`'), 'a&lt;b&gt;&quot;c&#39;&amp;&#58;&#96;');
});

test('the page makes no network references, even when a rule names a URL', () => {
  const { l, pending } = everyState();
  addRule(l, { text: 'Docs live at https://example.com/docs and http://intranet.example.org' }, { now: NOW });
  const html = buildPage(l, { pending, now: NOW, local: new Map([[l.rules[0].id, 1]]) });
  assert.ok(!/https?:/i.test(html), 'no http: or https: anywhere');
  assert.ok(!/\b(src|href)\s*=\s*["']?(?!#)[a-z]*\/\//i.test(html), 'no external src / href');
  assert.ok(!/<link\b|@import|url\(|<iframe|<img|fetch\(|XMLHttpRequest|<base\b/i.test(html));
  assert.ok(!/xmlns=/.test(html), 'inline SVG needs no namespace URL');
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
});

test('resume command next to a rule whose origin has a session id; none without one', () => {
  const { l, ids } = everyState();
  const html = buildPage(l, { now: NOW });
  assert.ok(html.includes(`claude --resume ${SID}`));
  const card = (id) => html.slice(html.indexOf(`id="rule-${id}"`), html.indexOf('</details>', html.indexOf(`id="rule-${id}"`)));
  assert.match(card(ids.active), /claude --resume/);
  assert.doesNotMatch(card(ids.stale), /claude --resume/);
  // Anything that isn't a plain id is dropped, so no command can be smuggled in.
  assert.equal(cleanSessionId('abc; rm -rf ~'), null);
  assert.equal(cleanSessionId('short'), null);
  assert.equal(cleanSessionId(SID), SID);
});

test('violations (ledger plus this machine), hard rules, checks and the token budget', () => {
  const { l, ids, pending } = everyState();
  const local = new Map([[ids.active, 3]]);
  const m = pageModel(l, { local, pending, now: NOW });
  const a = m.rules.find((x) => x.rule.id === ids.active);
  assert.deepEqual([a.ledgerViolations, a.localViolations, a.violations], [2, 3, 5]);
  assert.equal(m.violations, 5);
  assert.equal(m.hard, 1);
  assert.equal(m.checked, 1);
  assert.equal(m.budget, SESSION_START_BUDGET);
  const html = buildPage(l, { local, pending, now: NOW });
  assert.match(html, /5× broken/);
  assert.match(html, /3 on this machine only/);
  assert.match(html, /⛔ Hard rule/);
  assert.match(html, /✓ Script check/);
  assert.match(html, new RegExp(`~${m.tokens}<span class="of"> / ${SESSION_START_BUDGET}`));
  // Over budget: the tile says so.
  const big = emptyLedger();
  for (let i = 0; i < 40; i++) addRule(big, { text: `Whole-project rule number ${i} that is long enough to cost tokens every session` }, { now: NOW });
  assert.match(buildPage(big, { now: NOW }), /tile budget over/);
});

test('an empty ledger gives a page that says so', () => {
  const html = buildPage(emptyLedger(), { now: NOW });
  assert.match(html, /No rules in force yet/);
  assert.match(html, /No rule has been broken yet/);
});

// ---- The command line ---------------------------------------------------------------------------------------

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-page-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
  return root;
}
const run = (root, args, env = {}, input) =>
  spawnSync(nsit, args, { cwd: root, input, encoding: 'utf8', env: { ...process.env, NSIT_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: '', ...env } });

test('nsit add and Approve record the session id in the origin', () => {
  const root = project();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-data-'));
  assert.equal(run(root, ['add'], { CLAUDE_CODE_SESSION_ID: SID }, JSON.stringify({ text: 'Use pnpm.' })).status, 0);
  assert.equal(run(root, ['add'], {}, JSON.stringify({ text: 'Use tabs.' })).status, 0);
  addPending(data, root, [{ text: 'Avoid default exports.', why: '', scope: { paths: [] }, strength: 'remind', expiry: null, replaces: [] }], { sessionId: 'captured-session-0001' });
  assert.equal(run(root, ['pending', 'approve'], { CLAUDE_PLUGIN_DATA: data, CLAUDE_CODE_SESSION_ID: SID }).status, 0);
  const rules = JSON.parse(fs.readFileSync(path.join(root, '.claude/never-say-it-twice/ledger.json'), 'utf8')).rules;
  const by = (t) => rules.find((r) => r.text === t).origin.session;
  assert.equal(by('Use pnpm.'), SID);
  assert.equal(by('Use tabs.'), undefined);
  assert.equal(by('Avoid default exports.'), 'captured-session-0001', 'the session it was captured in, not the approving one');
});

test('nsit rules-page writes one file outside the project; --open opens it or prints the path', () => {
  const root = project();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-data-'));
  run(root, ['add'], { CLAUDE_CODE_SESSION_ID: SID }, JSON.stringify({ text: 'Use the logger', scope: { paths: ['src/**'] }, check: { kind: 'forbid-pattern', pattern: 'console\\.log' } }));
  const id = JSON.parse(fs.readFileSync(path.join(root, '.claude/never-say-it-twice/ledger.json'), 'utf8')).rules[0].id;
  addViolations(data, root, [{ ruleId: id, key: 'k', date: '2026-12-14', checkpoint: 'commit', where: 'src/a.js:1' }], { sessionId: 'x' });
  addItems(data, root, 's', [{ key: 'k2', ruleId: id, text: 'Use the logger', missing: [{ kind: 'glob', value: 'src/**' }] }]);
  const status = () => execFileSync('git', ['status', '--porcelain', '--ignored'], { cwd: root, encoding: 'utf8' });
  const before = status();

  const r = run(root, ['rules-page'], { CLAUDE_PLUGIN_DATA: data });
  assert.equal(r.status, 0, r.stderr);
  const file = pagePath(root, data);
  assert.ok(r.stdout.includes(file));
  assert.ok(!path.resolve(file).startsWith(fs.realpathSync(root)));
  assert.equal(status(), before, 'nothing written into the project');
  const html = fs.readFileSync(file, 'utf8');
  assert.match(html, /1× broken/);
  assert.match(html, /data-state="stale"/);
  assert.ok(html.includes(`claude --resume ${SID}`));

  const opened = run(root, ['rules-page', '--open'], { CLAUDE_PLUGIN_DATA: data, NSIT_OPEN_CMD: 'true' });
  assert.match(opened.stdout, /Opened the rules page/);
  const failed = run(root, ['list', '--open'], { CLAUDE_PLUGIN_DATA: data, NSIT_OPEN_CMD: 'false' });
  assert.match(failed.stdout, /Could not open a browser\. Rules page .*: .*rules-/);
  const missing = run(root, ['rules-page', '--open'], { CLAUDE_PLUGIN_DATA: data, NSIT_OPEN_CMD: '/nonexistent/opener' });
  assert.equal(missing.status, 0);
  assert.match(missing.stdout, /Could not open a browser/);

  // No data folder: the OS temp folder.
  const tmp = run(root, ['rules-page'], { CLAUDE_PLUGIN_DATA: '', NSIT_DATA_DIR: '', CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-cfg-')) });
  assert.equal(tmp.status, 0, tmp.stderr);
  assert.ok(tmp.stdout.includes(path.join(os.tmpdir(), 'never-say-it-twice')));
  assert.equal(status(), before);
});
