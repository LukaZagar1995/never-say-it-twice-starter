// Local, never-committed state for capture (design D2, D12), kept in the plugin's data folder:
//   turns/<session>.json     a turn whose prompt looked rule-like; the Stop hook takes it and deletes it.
//   pending/<project>.json   the approval batch: drafts and recorded rule violations waiting for Approve / Review /
//                            Don't do anything. Never written into the project: until approved, drafts apply to the
//                            current session only and violations count on this machine only.
//   violations/<project>.json  violations the user chose not to write into the ledger. Still counted here, so a
//                            rule broken once is still blocked at edit time (D9); never offered again.
//   The batch also holds what session start found (D16, D17): stale rules (s1, s2…: repoint / rewrite / expire)
//   and rules whose revisit date came (d1, d2…: keep / change / expire).
//   The batch also holds what other branches showed (P10): a rule this branch adds that another pending branch
//   adds too or contradicts (b1, b2…: use theirs / merge into one / keep both / drop mine), and after a merge,
//   two rules that now contradict on this branch (c1, c2…: keep A / keep B / merge into one).
//   dismissed/<project>.json   stale, revisit and duplicate findings the user chose "Don't do anything" for: not
//                            offered again for 14 days. Contradictions are never dismissed: they block the push.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { maskSensitive } from './redact.mjs';

export const PLUGIN_NAME = 'never-say-it-twice';
const PENDING_MAX_AGE_DAYS = 14;

/** A short stable key for a project folder, so pending drafts of different projects never mix. */
export function projectKey(root) {
  let real = path.resolve(root);
  try {
    real = fs.realpathSync(real); // /var and /private/var, symlinked checkouts: one project, one key
  } catch {
    /* a folder that doesn't exist (tests) keeps its plain path */
  }
  return crypto.createHash('sha1').update(real).digest('hex').slice(0, 16);
}

const safeId = (id) => String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);

/**
 * The plugin's data folder. Hooks get CLAUDE_PLUGIN_DATA from Claude Code; the Bash tool (where `nsit` runs)
 * does not, so `nsit` looks for the plugin's folder under ~/.claude/plugins/data, preferring the one that holds
 * pending drafts for this project.
 */
export function dataDir({ env = process.env, root = null } = {}) {
  if (env.CLAUDE_PLUGIN_DATA) return env.CLAUDE_PLUGIN_DATA;
  if (env.NSIT_DATA_DIR) return env.NSIT_DATA_DIR;
  const base = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'data');
  let names;
  try {
    names = fs.readdirSync(base).filter((n) => n === PLUGIN_NAME || n.startsWith(`${PLUGIN_NAME}-`));
  } catch {
    return null;
  }
  const dirs = names.map((n) => path.join(base, n));
  if (root) {
    const withPending = dirs.find((d) => fs.existsSync(path.join(d, 'pending', `${projectKey(root)}.json`)));
    if (withPending) return withPending;
  }
  const mtime = (d) => {
    try {
      return fs.statSync(d).mtimeMs;
    } catch {
      return 0;
    }
  };
  return dirs.sort((a, b) => mtime(b) - mtime(a))[0] || null;
}

function writeJson(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// ---- Marked turns ---------------------------------------------------------------------------------------

const turnPath = (dir, sessionId) => path.join(dir, 'turns', `${safeId(sessionId)}.json`);

/** Marks this session's current turn as a capture candidate. Prompts are masked and clipped before they're kept. */
export function markTurn(dir, sessionId, { root, prompt, candidates }) {
  if (!safeId(sessionId)) return;
  const p = turnPath(dir, sessionId);
  const prev = readJson(p);
  const turn = prev && prev.root === root ? prev : { root, prompts: [], candidates: [] };
  turn.prompts.push(maskSensitive(String(prompt || '')).slice(0, 2000));
  turn.candidates.push(...candidates.map(maskSensitive));
  turn.at = new Date().toISOString();
  writeJson(p, turn);
}

/**
 * Marks this session's current turn for a lesson (design D18): a failed-then-worked pair, a command that keeps
 * failing, or a bug-fix commit. The Stop hook drafts it in the background, with any captured rules.
 */
export function markLesson(dir, sessionId, { root, lesson }) {
  if (!safeId(sessionId)) return;
  const p = turnPath(dir, sessionId);
  const prev = readJson(p);
  const turn = prev && prev.root === root ? prev : { root, prompts: [], candidates: [] };
  turn.lessons = [...(turn.lessons || []), lesson].slice(-6);
  turn.at = new Date().toISOString();
  writeJson(p, turn);
}

/** Takes (reads and deletes) the marked turn, so it is processed at most once. Null when the turn wasn't marked. */
export function takeTurn(dir, sessionId) {
  if (!safeId(sessionId)) return null;
  const p = turnPath(dir, sessionId);
  const turn = readJson(p);
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* fail open */
  }
  return turn;
}

// ---- Pending drafts -------------------------------------------------------------------------------------

const pendingPath = (dir, root) => path.join(dir, 'pending', `${projectKey(root)}.json`);

export function loadPending(dir, root, { now = new Date() } = {}) {
  const data = (dir && readJson(pendingPath(dir, root))) || null;
  const empty = { root, drafts: [], violations: [], stale: [], revisits: [], branches: [], merged: [], offered: {} };
  if (!data || !Array.isArray(data.drafts)) return empty;
  const cutoff = now.getTime() - PENDING_MAX_AGE_DAYS * 86400e3;
  // Drafts expire; violations don't: they are facts, and escalation depends on them.
  data.drafts = data.drafts.filter((d) => Date.parse(d.capturedAt || 0) >= cutoff);
  data.violations = Array.isArray(data.violations) ? data.violations : [];
  data.stale = Array.isArray(data.stale) ? data.stale : [];
  data.revisits = Array.isArray(data.revisits) ? data.revisits : [];
  data.branches = Array.isArray(data.branches) ? data.branches : [];
  data.merged = Array.isArray(data.merged) ? data.merged : [];
  data.offered = data.offered || {};
  return data;
}

/** True when the batch holds anything at all. */
export const batchSize = (data) =>
  data.drafts.length + data.violations.length + (data.stale || []).length + (data.revisits || []).length +
  (data.branches || []).length + (data.merged || []).length;

export function savePending(dir, root, data) {
  const p = pendingPath(dir, root);
  if (!batchSize({ stale: [], revisits: [], violations: [], ...data })) {
    fs.rmSync(p, { force: true });
    return;
  }
  writeJson(p, data);
}

/** Adds cleaned drafts, numbering them p1, p2… after any already pending. Returns the drafts added. */
export function addPending(dir, root, drafts, { sessionId, now = new Date() } = {}) {
  const data = loadPending(dir, root, { now });
  let n = data.drafts.reduce((m, d) => Math.max(m, Number(String(d.pid).slice(1)) || 0), 0);
  const added = drafts.map((d) => ({ pid: `p${++n}`, ...d, sessionId: safeId(sessionId), capturedAt: now.toISOString() }));
  data.drafts.push(...added);
  savePending(dir, root, data);
  return added;
}

/** Removes the drafts with these ids (all when none given). Returns the removed drafts. */
export function removePending(dir, root, pids = []) {
  const data = loadPending(dir, root);
  const pick = (d) => !pids.length || pids.includes(d.pid);
  const removed = data.drafts.filter(pick);
  data.drafts = data.drafts.filter((d) => !pick(d));
  savePending(dir, root, data);
  return removed;
}

// ---- Violations ------------------------------------------------------------------------------------------
// Counted here the moment a checkpoint blocks (so escalation to edit time works at once), and written into the
// committed ledger only when the user approves the batch. Checkpoints never touch the project's files.

const localPath = (dir, root) => path.join(dir, 'violations', `${projectKey(root)}.json`);

export function loadLocalViolations(dir, root) {
  const data = (dir && readJson(localPath(dir, root))) || null;
  return { violations: data && Array.isArray(data.violations) ? data.violations : [] };
}

/**
 * Records violations ({ ruleId, date, checkpoint, where, key }) in the batch. The same key (rule, file, line
 * text) in the same session is recorded once, however many checkpoints see it. Returns the entries added.
 */
export function addViolations(dir, root, entries, { sessionId, now = new Date() } = {}) {
  if (!dir || !entries.length) return [];
  const sid = safeId(sessionId);
  const data = loadPending(dir, root, { now });
  const seen = new Set([...data.violations, ...loadLocalViolations(dir, root).violations].map((v) => `${v.sessionId}:${v.key}`));
  let n = data.violations.reduce((m, v) => Math.max(m, Number(String(v.vid).slice(1)) || 0), 0);
  const added = [];
  for (const e of entries) {
    if (seen.has(`${sid}:${e.key}`)) continue;
    seen.add(`${sid}:${e.key}`);
    added.push({ vid: `v${++n}`, ...e, sessionId: sid, at: now.toISOString() });
  }
  if (!added.length) return [];
  data.violations.push(...added);
  savePending(dir, root, data);
  return added;
}

/** Violations per rule id not yet in the ledger: waiting in the batch, or kept on this machine. */
export function localViolationCounts(dir, root) {
  const counts = new Map();
  if (!dir) return counts;
  for (const v of [...loadPending(dir, root).violations, ...loadLocalViolations(dir, root).violations]) {
    counts.set(v.ruleId, (counts.get(v.ruleId) || 0) + 1);
  }
  return counts;
}

/** Takes the violations with these ids (all when none given) out of the batch. Returns them. */
export function removeViolations(dir, root, vids = []) {
  const data = loadPending(dir, root);
  const pick = (v) => !vids.length || vids.includes(v.vid);
  const removed = data.violations.filter(pick);
  data.violations = data.violations.filter((v) => !pick(v));
  savePending(dir, root, data);
  return removed;
}

/** Don't do anything, for violations: out of the batch, never offered again, still counted on this machine. */
export function keepViolationsLocal(dir, root, vids = []) {
  const removed = removeViolations(dir, root, vids);
  if (removed.length) {
    const local = loadLocalViolations(dir, root);
    local.violations.push(...removed.map(({ vid, ...v }) => v));
    writeJson(localPath(dir, root), { violations: local.violations.slice(-1000) });
  }
  return removed;
}

/** Records that the batch was put in front of this session, so it is offered at most once per session. */
export function markOffered(dir, root, sessionId, now = new Date()) {
  const data = loadPending(dir, root);
  if (!batchSize(data)) return;
  data.offered[safeId(sessionId)] = now.toISOString();
  savePending(dir, root, data);
}

// ---- Stale rules and revisits (D16, D17) ----------------------------------------------------------------
// Found at session start (and stale paths at checkpoints). Each has a `key` (rule + what was found), so the same
// finding is never added twice, and a dismissed one isn't offered again for DISMISS_DAYS.

const DISMISS_DAYS = 14;
const dismissedPath = (dir, root) => path.join(dir, 'dismissed', `${projectKey(root)}.json`);
export const ITEM_LISTS = { s: 'stale', d: 'revisits', b: 'branches', c: 'merged' };

function loadDismissed(dir, root, now = new Date()) {
  const data = (dir && readJson(dismissedPath(dir, root))) || {};
  const cutoff = now.getTime() - DISMISS_DAYS * 86400e3;
  return Object.fromEntries(Object.entries(data).filter(([, at]) => Date.parse(at) >= cutoff));
}

export function isDismissed(dir, root, key, now = new Date()) {
  return Boolean(loadDismissed(dir, root, now)[key]);
}

/** Adds stale items (s…) or revisit items (d…), skipping keys already waiting or dismissed. Returns those added. */
export function addItems(dir, root, kind, items, { now = new Date() } = {}) {
  if (!dir || !items.length) return [];
  const list = ITEM_LISTS[kind];
  const data = loadPending(dir, root, { now });
  const dismissed = loadDismissed(dir, root, now);
  const have = new Set(data[list].map((i) => i.key));
  let n = data[list].reduce((m, i) => Math.max(m, Number(String(i.id).slice(1)) || 0), 0);
  const added = [];
  for (const item of items) {
    if (have.has(item.key) || dismissed[item.key]) continue;
    have.add(item.key);
    added.push({ id: `${kind}${++n}`, ...item, at: now.toISOString() });
  }
  if (!added.length) return [];
  data[list].push(...added);
  savePending(dir, root, data);
  return added;
}

/** Changes one stale or revisit item in place (the background rewrite draft). Returns it, or null. */
export function updateItem(dir, root, id, patch) {
  const data = loadPending(dir, root);
  const item = (data[ITEM_LISTS[String(id)[0]]] || []).find((i) => i.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  savePending(dir, root, data);
  return item;
}

/** Takes stale / revisit items out of the batch: these ids, or those for which keep(item) is false. */
export function removeItems(dir, root, { ids = null, keep = null } = {}) {
  const data = loadPending(dir, root);
  const removed = [];
  for (const list of Object.values(ITEM_LISTS)) {
    data[list] = data[list].filter((i) => {
      const drop = ids ? ids.includes(i.id) : keep ? !keep(i) : false;
      if (drop) removed.push(i);
      return !drop;
    });
  }
  if (removed.length) savePending(dir, root, data);
  return removed;
}

/** Don't do anything, for stale / revisit items: out of the batch and not offered again for 14 days. */
export function dismissItems(dir, root, ids = null, now = new Date()) {
  const data = loadPending(dir, root);
  const all = [...data.stale, ...data.revisits, ...data.branches, ...data.merged];
  const removed = removeItems(dir, root, { ids: ids && ids.length ? ids : all.map((i) => i.id) });
  if (removed.length) {
    const d = loadDismissed(dir, root, now);
    for (const i of removed) if (i.kind !== 'contradiction') d[i.key] = now.toISOString();
    writeJson(dismissedPath(dir, root), d);
  }
  return removed;
}

// ---- What Claude is told ---------------------------------------------------------------------------------
// Kept short (design D4: about 150 tokens at most when something matched).

const draftLine = (d) => `- ${d.text}${d.scope.paths.length ? ` (in ${d.scope.paths.join(', ')})` : ''} [${d.pid}]`;

/** One line per rule: how often it was broken, where, and the batch ids. */
function violationLines(violations) {
  const byRule = new Map();
  for (const v of violations) {
    if (!byRule.has(v.ruleId)) byRule.set(v.ruleId, []);
    byRule.get(v.ruleId).push(v);
  }
  return [...byRule.entries()].map(([id, vs]) => {
    const where = vs.slice(0, 2).map((v) => `${v.checkpoint} ${v.where}`).join(', ') + (vs.length > 2 ? ', …' : '');
    return `- rule ${id} broken ${vs.length}× (${where}) [${vs.map((v) => v.vid).join(' ')}]`;
  });
}

const HOW_TO_OFFER =
  "Offer once: Approve / Review / Don't do anything (AskUserQuestion, else in text). " +
  'Approve: `nsit pending approve [ids]`. Don\'t: `nsit pending discard [ids]` (no ids: all). Review: approve-rules skill.';
const HOW_TO_CHOOSE = 'One item: `nsit pending repoint|rewrite|expire|keep <id>`.';
const HOW_TO_B = 'b: `nsit pending theirs|merge|both|drop <id>`.';
const HOW_TO_C = 'c: `nsit pending keep <id> <rule id>|merge <id>`.';

const clipText = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const MAX_ITEM_LINES = 4;

/** What a stale item's missing anchors are, in a few words. */
export function missingLabel(missing) {
  return missing
    .slice(0, 3)
    .map((a) =>
      a.kind === 'ident' ? `\`${a.value}\` is no longer in its files`
        : a.kind === 'script' ? `script "${a.value}" is gone from package.json`
          : a.kind === 'make' ? `make target "${a.value}" is gone`
            : a.kind === 'glob' ? `${a.value} matches no file`
              : `${a.value} is gone`
    )
    .join(', ');
}

function suggestionLabel(s) {
  const sug = s.suggestion;
  if (sug && sug.action === 'repoint') return `Approve repoints it (${sug.map.map((m) => `${m.from} → ${m.to}`).join(', ')})`;
  if (sug && sug.action === 'rewrite') return `Approve rewrites it: "${clipText(sug.rule.text, 80)}"`;
  if (s.drafting) return 'a rewrite is being drafted; needs a choice';
  return 'needs a choice';
}

const staleLine = (s, n) => `- rule ${s.ruleId} "${clipText(s.text, n)}": ${missingLabel(s.missing)}. ${suggestionLabel(s)}. [${s.id}]`;
const revisitLine = (d, n) => `- rule ${d.ruleId} "${clipText(d.text, n)}": revisit date ${d.date} reached. Approve keeps it. [${d.id}]`;
const KIND_WORDS = { same: 'same as', narrower: 'overlaps', contradiction: 'CONTRADICTS' };
/** A rule this branch adds next to one another pending branch adds (P10). */
const branchLine = (b, n) =>
  `- ${b.mine.id} "${clipText(b.mine.text, n)}" ${KIND_WORDS[b.kind] || 'overlaps'} ${b.theirs.id} on ${b.branch} [${b.id}]`;
/** Two rules that met in a merge (P3). */
const mergedLine = (c, n) =>
  `- ${c.a.id} "${clipText(c.a.text, n)}" ${c.kind === 'contradiction' ? 'contradicts' : 'repeats'} ${c.b.id} "${clipText(c.b.text, n)}": keep A / keep B / merge [${c.id}]`;

/** How much of the batch to spell out. Session start tightens this until its context fits ~300 tokens (D4). */
export const FULL = { items: MAX_ITEM_LINES, clip: 60 };

function capped(lines, max) {
  const out = lines.slice(0, max);
  if (lines.length > max) out.push(`- …and ${lines.length - max} more (nsit pending list)`);
  return out;
}

/** A lesson in one line (D18): the rule, then what went wrong. "Keeps failing" asks whether to keep a rule at all. */
const lessonLine = (d, n = 90) => {
  const where = d.scope.paths.length ? ` (in ${d.scope.paths.join(', ')})` : '';
  const from = d.note ? ` (from: ${clipText(d.note, n)})` : '';
  return d.lesson === 'keeps-failing'
    ? `- This keeps failing${from}: want a rule for it? Draft: ${d.text}${where} [${d.pid}]`
    : `- ${d.text}${where}${d.check && d.check.kind === 'forbid-command' ? ' (blocks the failed command)' : ''}${from} [${d.pid}]`;
};
const LESSONS_HEADER = 'never-say-it-twice drafted lesson(s) from what went wrong. Not saved; follow them this session only until approved:';

function batchLines(allDrafts, violations, draftsHeader, { stale = [], revisits = [], branches = [], merged = [] } = {}, caps = FULL) {
  const lines = [];
  const drafts = allDrafts.filter((d) => !d.lesson);
  const lessons = allDrafts.filter((d) => d.lesson);
  if (drafts.length) lines.push(draftsHeader.replace('{n}', drafts.length), ...capped(drafts.map(draftLine), Math.max(caps.items, 5)));
  if (lessons.length) lines.push(LESSONS_HEADER, ...capped(lessons.map((d) => lessonLine(d, caps.clip + 30)), Math.max(caps.items, 3)));
  if (violations.length) {
    lines.push("Rule violations recorded on this machine. Approve writes them into the ledger history; Don't keeps them on this machine only, still counted:", ...capped(violationLines(violations), caps.items));
  }
  if (stale.length) lines.push('Stale rules (they name code that moved or went away): repoint / rewrite / expire?', ...capped(stale.map((x) => staleLine(x, caps.clip)), caps.items));
  if (revisits.length) lines.push('Rules to revisit: still valid? keep / change / expire.', ...capped(revisits.map((x) => revisitLine(x, caps.clip)), caps.items));
  if (branches.length) lines.push('Rules another branch also adds: use theirs (Approve) / merge into one wording / keep both / drop mine?', ...capped(branches.map((x) => branchLine(x, caps.clip)), caps.items));
  if (merged.length) lines.push('Rules that met in a merge:', ...capped(merged.map((x) => mergedLine(x, caps.clip - 10)), caps.items));
  return lines;
}

const howTo = (items = {}) =>
  [
    HOW_TO_OFFER,
    (items.stale || []).length || (items.revisits || []).length ? HOW_TO_CHOOSE : '',
    (items.branches || []).length ? HOW_TO_B : '',
    (items.merged || []).length ? HOW_TO_C : '',
  ].filter(Boolean).join(' ');

/** stderr of the Stop hook when it wakes Claude right after capture (design D12). */
export function rewakeMessage(drafts, violations = [], items = {}) {
  return [
    ...batchLines(
      drafts,
      violations,
      'never-say-it-twice noted {n} rule(s) the user stated. Not saved; follow them this session only until approved:',
      items
    ),
    howTo(items),
  ].join('\n');
}

/** UserPromptSubmit (or SessionStart) context when a batch is waiting that this session hasn't been offered yet. */
export function pendingContext(drafts, violations = [], items = {}, caps = FULL) {
  const head = drafts.length ? [] : ['never-say-it-twice: a batch awaits approval.'];
  return [
    ...head,
    ...batchLines(
      drafts,
      violations,
      'never-say-it-twice: {n} captured rule(s) await approval. Not saved; follow them this session only:',
      items,
      caps
    ),
    `After answering the user. ${howTo(items)}`,
  ].join('\n');
}
