// The ledger: the project's shared source of truth for rules (design D2). Committed with the project,
// never loaded into Claude's context. Generated files (render.mjs) are what Claude actually reads.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertClean } from './redact.mjs';
import { readEvents, writeEvent, applyEvents, applyEvent, eventText, eventFileName } from './events.mjs';

export const LEDGER_REL = '.claude/never-say-it-twice/ledger.json';
export const ROLES = ['user', 'claude', 'failed-command', 'bug-fix', 'review'];
export const STRENGTHS = ['remind', 'block'];
export const EXPIRY_KINDS = ['revisit', 'branch-merged', 'path-exists', 'path-gone', 'dependency'];
// Checks a script can run (design D5, D9). A rule with no check is a "prose rule": only the model review at
// push / PR time (D11) looks at it. Add a kind here and in lib/checks.mjs to extend the set.
//   forbid-pattern: a regex that must not appear in added lines of files in the rule's scope.
//   forbid-command: a regex a Bash command must not match.
export const CHECK_KINDS = ['forbid-pattern', 'forbid-command'];
export const CHECK_FLAGS = /^i?$/;
export const DEPENDENCY_CONDITION = /^(present|absent|>=v?\d+(\.\d+){0,2})$/;

export function ledgerPath(root) {
  return path.join(root, LEDGER_REL);
}

// ---- Format (design P1, P7, P11a, P12) --------------------------------------------------------------------
// Version 2: one rule per line, sorted by id, with the commas on lines of their own. Two branches that each add a
// rule insert one line pair each; unless both land between the same two rules, git (and github.com) merges them
// without a conflict. A rule's line holds only what people decide (text, scope, status…): violation counts,
// expiry and revisits are event files (lib/events.mjs), anchors are cached on this machine (lib/anchors.mjs).
// A version 1 ledger is converted once, at the first session start with this plugin (convertV1).

/** The ledger format this plugin reads and writes. A newer one is left untouched ("update the plugin"). */
export const LEDGER_VERSION = 2;

export class LedgerTooNewError extends Error {
  constructor(version) {
    super(
      `${LEDGER_REL} is format version ${version}, newer than this never-say-it-twice plugin understands ` +
        `(version ${LEDGER_VERSION}). Update the plugin. The ledger was left untouched.`
    );
    this.version = version;
  }
}

export function emptyLedger() {
  return withHidden({ version: LEDGER_VERSION, rules: [] });
}

/** Fields worked out on load (events, the anchor cache), never written into the ledger. */
const DERIVED = new Set(['violations', 'anchors', 'expiredBy', 'revisitedOn']);
const RULE_KEYS = ['id', 'text', 'why', 'scope', 'strength', 'expiry', 'check', 'origin', 'status', 'replacedBy', 'history'];

/** Hidden, never-serialised parts of a loaded ledger: events to write on save, anchors from a conversion. */
function withHidden(ledger, { events = [], anchors = {}, converted = false } = {}) {
  for (const [k, v] of Object.entries({ newEvents: events, convertedAnchors: anchors, converted })) {
    Object.defineProperty(ledger, k, { value: v, enumerable: false, writable: true, configurable: true });
  }
  return ledger;
}

/** A rule as the ledger stores it: fixed key order, derived fields left out, the stored status restored. */
export function storedRule(rule) {
  const out = {};
  for (const k of RULE_KEYS) {
    if (!(k in rule) || rule[k] === undefined) continue;
    if (k === 'status') out.status = rule.expiredBy ? rule.expiredBy.storedStatus : rule.status;
    else if (k === 'history') out.history = (rule.history || []).filter((h) => !h.fromEvent);
    else out[k] = rule[k];
  }
  for (const k of Object.keys(rule)) if (!RULE_KEYS.includes(k) && !DERIVED.has(k) && rule[k] !== undefined) out[k] = rule[k];
  return out;
}

/** One rule's line. Deterministic: the same rule always gives the same bytes, on every branch and machine. */
export const ruleText = (rule) => JSON.stringify(storedRule(rule));

/** The ledger file's text: sorted by id, one rule per line, commas on their own lines. */
export function formatLedger(ledger) {
  const rules = [...ledger.rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const lines = ['{', `  "version": ${LEDGER_VERSION},`];
  if (!rules.length) lines.push('  "rules": []');
  else {
    lines.push('  "rules": [');
    rules.forEach((r, i) => {
      if (i) lines.push('    ,');
      lines.push(`    ${ruleText(r)}`);
    });
    lines.push('  ]');
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

/**
 * Parses ledger text without converting or checking the version: { version, rules }. Used for other branches'
 * ledgers and git's merge stages, which may be either format. Throws on text that isn't a ledger.
 */
export function parseLedgerText(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.rules)) throw new Error(`${LEDGER_REL} is not a valid ledger`);
  return { version: Number(data.version) || 1, rules: data.rules.filter((r) => r && typeof r.id === 'string') };
}

/** The version a ledger file declares, without parsing it all. 0: no ledger. */
export function ledgerVersionOf(root) {
  let text;
  try {
    text = fs.readFileSync(ledgerPath(root), 'utf8');
  } catch {
    return 0;
  }
  const m = /"version"\s*:\s*(\d+)/.exec(text.slice(0, 200));
  return m ? Number(m[1]) : 1;
}

/**
 * Converts a version 1 ledger (P12): the same rules and ids; stored violation counts and expiry move into events;
 * anchors move into this machine's cache. Pure and deterministic (two branches converting the same ledger get
 * the same result): returns { ledger, events, anchors }.
 */
export function convertV1(data) {
  const events = [];
  const anchors = {};
  const rules = [];
  for (const old of data.rules || []) {
    if (!old || typeof old.id !== 'string') continue;
    const rule = { ...old };
    const history = Array.isArray(old.history) ? old.history : [];
    const kept = [];
    let violated = 0;
    let expired = null;
    for (const h of history) {
      if (h && h.event === 'violated') {
        violated++;
        events.push({ rule: rule.id, event: 'violated', date: h.date || (old.origin && old.origin.date) || '1970-01-01', checkpoint: h.checkpoint || null, where: h.where || null, n: violated });
      } else if (h && h.event === 'expired' && old.status === 'expired') expired = h;
      else kept.push(h);
    }
    const lastDate = history.length ? history[history.length - 1].date : (old.origin && old.origin.date) || '1970-01-01';
    for (let i = violated; i < (Number(old.violations) || 0); i++) {
      events.push({ rule: rule.id, event: 'violated', date: lastDate, checkpoint: 'unknown', where: null, n: i + 1 });
    }
    if (old.status === 'expired') {
      rule.status = 'active';
      events.push({ rule: rule.id, event: 'expired', date: (expired && expired.date) || lastDate, reason: (expired && expired.reason) || 'expired before format 2' });
    }
    rule.history = kept;
    if (Array.isArray(old.anchors)) anchors[rule.id] = old.anchors;
    delete rule.violations;
    delete rule.anchors;
    rules.push(rule);
  }
  // `n` only keeps two identical violations of one rule apart in the stable file names; it isn't stored.
  const named = events.map(({ n, ...e }) => ({ ...e, file: eventFileName({ ...e, n }, { stable: true }) }));
  return { ledger: { version: LEDGER_VERSION, rules }, events: named, anchors };
}

export function loadLedger(root) {
  const p = ledgerPath(root);
  if (!fs.existsSync(p)) return emptyLedger();
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!data || !Array.isArray(data.rules)) throw new Error(`${LEDGER_REL} is not a valid ledger`);
  const version = Number(data.version) || 1;
  if (version > LEDGER_VERSION) throw new LedgerTooNewError(version);
  let ledger;
  if (version < LEDGER_VERSION) {
    const c = convertV1(data);
    ledger = withHidden(c.ledger, { events: c.events, anchors: c.anchors, converted: true });
  } else ledger = withHidden({ version: LEDGER_VERSION, rules: data.rules.filter((r) => r && typeof r.id === 'string') });
  applyEvents(ledger, [...readEvents(root), ...ledger.newEvents]);
  return ledger;
}

/**
 * Writes the ledger (atomically: temp file + rename, so a parallel session never reads half a file) when its
 * bytes changed, and any new event files. Never touches a ledger newer than this plugin understands.
 * Returns { ledger: true when ledger.json was rewritten, events: names written }.
 */
export function saveLedger(root, ledger) {
  const onDisk = ledgerVersionOf(root);
  if (onDisk > LEDGER_VERSION) throw new LedgerTooNewError(onDisk);
  const text = formatLedger(ledger);
  assertClean(text);
  const pending = ledger.newEvents || [];
  for (const e of pending) assertClean(eventText(e));
  const written = pending.map((e) => writeEvent(root, e, { stable: Boolean(e.file) }));
  if (ledger.newEvents) ledger.newEvents = [];
  const p = ledgerPath(root);
  let before = null;
  try {
    before = fs.readFileSync(p, 'utf8');
  } catch {
    /* no ledger yet */
  }
  if (before === text) return { ledger: false, events: written };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
  return { ledger: true, events: written };
}

/** Queues an event: written with the next saveLedger(), and applied in memory at once. */
function addEvent(ledger, e) {
  assertClean(eventText(e));
  if (!ledger.newEvents) withHidden(ledger);
  ledger.newEvents.push(e);
  const rule = ledger.rules.find((r) => r.id === e.rule);
  if (rule) applyEvent(rule, e);
}

// ---- Ids (P7) -------------------------------------------------------------------------------------------

/** New ids: "r" and 8 hex characters. Rules saved before format 2 keep their "r" + 4 hex ids. */
function newId(ledger) {
  const taken = new Set(ledger.rules.map((r) => r.id));
  for (;;) {
    const id = 'r' + crypto.randomBytes(4).toString('hex');
    if (!taken.has(id)) return id;
  }
}

/**
 * The rule a full id or a short prefix names ("r3f9", "3f9a0c"). An exact id always wins. Throws when nothing or
 * more than one rule matches.
 */
export function resolveRuleId(ledger, ref) {
  const want = String(ref || '').trim().toLowerCase();
  if (!want) throw new Error('No rule id given');
  const exact = ledger.rules.find((r) => r.id === want || r.id === `r${want}`);
  if (exact) return exact.id;
  const prefix = want.startsWith('r') ? want : `r${want}`;
  const hits = prefix.length >= 3 ? ledger.rules.filter((r) => r.id.startsWith(prefix)) : [];
  if (hits.length === 1) return hits[0].id;
  if (hits.length > 1) throw new Error(`Rule id ${ref} is ambiguous: ${hits.map((r) => r.id).join(', ')}. Give more characters.`);
  throw new Error(`No rule ${ref}`);
}

const today = (now) => now.toISOString().slice(0, 10);

function normalisePaths(scope) {
  const paths = (scope && Array.isArray(scope.paths) ? scope.paths : [])
    .map((p) => String(p).trim().replace(/^\.\//, ''))
    .filter(Boolean);
  for (const p of paths) {
    if (p.startsWith('/') || p.includes('..')) throw new Error(`Scope path must be inside the project: ${p}`);
  }
  return [...new Set(paths)].sort();
}

function validateExpiry(expiry) {
  if (expiry == null) return null;
  if (!EXPIRY_KINDS.includes(expiry.kind)) {
    throw new Error(`Unknown expiry kind "${expiry.kind}". Use one of: ${EXPIRY_KINDS.join(', ')}`);
  }
  const need = { revisit: 'date', 'branch-merged': 'branch', 'path-exists': 'path', 'path-gone': 'path', dependency: 'package' };
  if (!expiry[need[expiry.kind]]) throw new Error(`Expiry "${expiry.kind}" needs "${need[expiry.kind]}"`);
  if (expiry.kind === 'revisit' && !/^\d{4}-\d{2}-\d{2}$/.test(expiry.date)) {
    throw new Error('A revisit date must look like YYYY-MM-DD');
  }
  if (expiry.kind === 'dependency') {
    const c = String(expiry.condition || 'present').replace(/\s+/g, '');
    if (!DEPENDENCY_CONDITION.test(c)) throw new Error('A dependency condition is "present", "absent" or ">=<version>"');
    return { ...expiry, condition: c };
  }
  return { ...expiry };
}

/** Validates a rule's optional `check`. Returns the clean check, or null for a prose rule. Throws when invalid. */
export function validateCheck(check) {
  if (check == null) return null;
  if (typeof check !== 'object' || !CHECK_KINDS.includes(check.kind)) {
    throw new Error(`Unknown check kind "${check && check.kind}". Use one of: ${CHECK_KINDS.join(', ')}`);
  }
  const pattern = String(check.pattern || '');
  if (!pattern) throw new Error(`Check "${check.kind}" needs "pattern" (a regular expression)`);
  if (pattern.length > 200) throw new Error('Keep a check pattern to 200 characters at most');
  const flags = check.flags == null ? '' : String(check.flags);
  if (!CHECK_FLAGS.test(flags)) throw new Error('Check flags may only be "i" (ignore case)');
  try {
    new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(`Check pattern is not a valid regular expression: ${err.message}`);
  }
  if (new RegExp(pattern, flags).test('')) throw new Error('Check pattern matches everything; make it specific');
  return { kind: check.kind, pattern, ...(flags ? { flags } : {}) };
}

/**
 * A Claude Code session id, or null. Kept in a rule's origin so `claude --resume <id>` can reopen the conversation
 * the rule came from. It names a local transcript, not a person, so it isn't personal data (D7).
 */
export function cleanSessionId(id) {
  const s = String(id || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/.test(s) ? s : null;
}

/** The session `nsit` runs in: Claude Code sets CLAUDE_CODE_SESSION_ID for the Bash tool. Null elsewhere. */
export const sessionFromEnv = (env = process.env) => cleanSessionId(env.CLAUDE_CODE_SESSION_ID);

/** Where a rule came from, in one line: role · date · branch@commit · ticket. */
export function originLabel(o = {}) {
  const where = [o.branch, o.commit && `@${o.commit}`].filter(Boolean).join('');
  return [o.role, o.date, where, o.ticket].filter(Boolean).join(' · ');
}

/**
 * Adds a rule. `input`: { text, why?, scope?: { paths: [] }, strength?, expiry?, check?, replaces?: [ids], role?, via?,
 * session? }. `session` (or a captured draft's `sessionId`) is the Claude Code session it was agreed in, when known.
 * Rules listed in `replaces` (full ids or unambiguous prefixes) are marked replaced, so two contradicting rules
 * never stay active (design D19). Returns the new rule. Throws on invalid or sensitive input; nothing is changed then.
 */
export function addRule(ledger, input, { now = new Date(), git = {} } = {}) {
  const text = String(input.text || '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('A rule needs text');
  if (text.length > 300) throw new Error('Keep a rule to one short line (300 characters at most)');
  const strength = input.strength || 'remind';
  if (!STRENGTHS.includes(strength)) throw new Error(`Strength must be one of: ${STRENGTHS.join(', ')}`);
  const role = input.role || 'user';
  if (!ROLES.includes(role)) throw new Error(`Role must be one of: ${ROLES.join(', ')}`);
  const replaces = [...new Set((Array.isArray(input.replaces) ? input.replaces : []).map((id) => resolveRuleId(ledger, id)))];
  for (const id of replaces) {
    const old = ledger.rules.find((r) => r.id === id);
    if (old.status !== 'active') throw new Error(`Rule ${id} is already ${old.status}`);
  }

  const session = cleanSessionId(input.session || input.sessionId || git.session);
  const rule = {
    id: newId(ledger),
    text,
    why: String(input.why || '').trim().replace(/\s+/g, ' '),
    scope: { paths: normalisePaths(input.scope) },
    strength,
    expiry: validateExpiry(input.expiry),
    check: validateCheck(input.check),
    origin: {
      role,
      via: input.via || 'remember',
      date: today(now),
      branch: git.branch || null,
      commit: git.commit || null,
      ticket: input.ticket || git.ticket || null,
      ...(session ? { session } : {}),
    },
    status: 'active',
    history: [{ date: today(now), event: 'created' }],
  };
  assertClean(rule);

  for (const id of replaces) {
    const old = ledger.rules.find((r) => r.id === id);
    old.status = 'replaced';
    old.replacedBy = rule.id;
    old.history.push({ date: today(now), event: `replaced by ${rule.id}` });
    rule.history.push({ date: today(now), event: `replaces ${id}` });
  }
  rule.violations = 0;
  ledger.rules.push(rule);
  return rule;
}

/** Retires a rule. It stays in the ledger as history, and leaves the generated files. */
export function forgetRule(ledger, ref, { reason = '', now = new Date() } = {}) {
  const rule = ledger.rules.find((r) => r.id === resolveRuleId(ledger, ref));
  if (rule.status !== 'active') throw new Error(`Rule ${rule.id} is already ${rule.status}`);
  assertClean(reason);
  rule.status = 'retired';
  rule.history.push({ date: today(now), event: 'forgotten', ...(reason ? { reason } : {}) });
  return rule;
}

/**
 * Expires a rule (design D16): its agreed end condition was met, or the user chose "expire" for a stale or
 * revisited rule in the batch (D17). Written as an `expired` event (P6), so the rule's line in the ledger doesn't
 * change; the rule keeps its history and leaves the generated files.
 */
export function expireRule(ledger, ref, { reason = '', now = new Date() } = {}) {
  const rule = ledger.rules.find((r) => r.id === resolveRuleId(ledger, ref));
  if (rule.status !== 'active') throw new Error(`Rule ${rule.id} is already ${rule.status}`);
  assertClean(reason);
  addEvent(ledger, { rule: rule.id, event: 'expired', date: today(now), ...(reason ? { reason } : {}) });
  return rule;
}

/** A rule whose revisit date came is still valid (D16): a `revisited` event, no more reminder for that date. */
export function keepRevisited(ledger, ref, { now = new Date() } = {}) {
  const rule = ledger.rules.find((r) => r.id === resolveRuleId(ledger, ref));
  if (rule.status !== 'active') throw new Error(`Rule ${rule.id} is already ${rule.status}`);
  addEvent(ledger, { rule: rule.id, event: 'revisited', date: today(now), outcome: 'kept' });
  return rule;
}

/** An approved violation (D9): a `violated` event with the date, the checkpoint and where. */
export function recordViolation(ledger, { ruleId, date, checkpoint, where }) {
  const rule = ledger.rules.find((r) => r.id === ruleId);
  if (!rule) return null;
  addEvent(ledger, { rule: rule.id, event: 'violated', date, checkpoint, where });
  return rule;
}

/** True when a rule's revisit date has come and it wasn't kept since. */
export const revisitDue = (rule, today) =>
  Boolean(rule.expiry && rule.expiry.kind === 'revisit' && rule.expiry.date <= today && !(rule.revisitedOn && rule.revisitedOn >= rule.expiry.date));

export function activeRules(ledger) {
  return ledger.rules.filter((r) => r.status === 'active');
}
