// The ledger: the project's shared source of truth for rules (design D2). Committed with the project,
// never loaded into Claude's context. Generated files (render.mjs) are what Claude actually reads.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertClean } from './redact.mjs';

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

export function emptyLedger() {
  return { version: 1, rules: [] };
}

export function loadLedger(root) {
  const p = ledgerPath(root);
  if (!fs.existsSync(p)) return emptyLedger();
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!data || !Array.isArray(data.rules)) throw new Error(`${LEDGER_REL} is not a valid ledger`);
  return data;
}

/** Writes atomically (temp file + rename), so a parallel session never reads half a file. */
export function saveLedger(root, ledger) {
  assertClean(ledger);
  const p = ledgerPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

function newId(ledger) {
  const taken = new Set(ledger.rules.map((r) => r.id));
  for (;;) {
    const id = 'r' + crypto.randomBytes(3).toString('hex').slice(0, 4);
    if (!taken.has(id)) return id;
  }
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
 * Rules listed in `replaces` are marked replaced, so two contradicting rules never stay active (design D19).
 * Returns the new rule. Throws on invalid or sensitive input; nothing is changed then.
 */
export function addRule(ledger, input, { now = new Date(), git = {} } = {}) {
  const text = String(input.text || '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('A rule needs text');
  if (text.length > 300) throw new Error('Keep a rule to one short line (300 characters at most)');
  const strength = input.strength || 'remind';
  if (!STRENGTHS.includes(strength)) throw new Error(`Strength must be one of: ${STRENGTHS.join(', ')}`);
  const role = input.role || 'user';
  if (!ROLES.includes(role)) throw new Error(`Role must be one of: ${ROLES.join(', ')}`);
  const replaces = Array.isArray(input.replaces) ? input.replaces : [];
  for (const id of replaces) {
    const old = ledger.rules.find((r) => r.id === id);
    if (!old) throw new Error(`No rule ${id} to replace`);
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
    violations: 0,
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
  ledger.rules.push(rule);
  return rule;
}

/** Retires a rule. It stays in the ledger as history, and leaves the generated files. */
export function forgetRule(ledger, id, { reason = '', now = new Date() } = {}) {
  const rule = ledger.rules.find((r) => r.id === id);
  if (!rule) throw new Error(`No rule ${id}`);
  if (rule.status !== 'active') throw new Error(`Rule ${id} is already ${rule.status}`);
  assertClean(reason);
  rule.status = 'retired';
  rule.history.push({ date: today(now), event: 'forgotten', ...(reason ? { reason } : {}) });
  return rule;
}

/**
 * Marks a rule expired (design D16): its agreed end condition was met, or the user chose "expire" for a stale or
 * revisited rule in the batch (D17). It stays in the ledger as history and leaves the generated files.
 */
export function expireRule(ledger, id, { reason = '', now = new Date() } = {}) {
  const rule = ledger.rules.find((r) => r.id === id);
  if (!rule) throw new Error(`No rule ${id}`);
  if (rule.status !== 'active') throw new Error(`Rule ${id} is already ${rule.status}`);
  assertClean(reason);
  rule.status = 'expired';
  rule.history.push({ date: today(now), event: 'expired', ...(reason ? { reason } : {}) });
  return rule;
}

export function activeRules(ledger) {
  return ledger.rules.filter((r) => r.status === 'active');
}
