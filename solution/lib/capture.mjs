// Automatic capture (design D3, D12, D16, D19): the deterministic parts.
//   - candidateSentences(): the precise keyword filter run when the shell fast path let a prompt through.
//   - isTemporary(): remarks like "for now" are never kept as rules, and never weaken one.
//   - extractionRequest() / parseModelOutput() / cleanDrafts(): around the one background model call.
// No model call and no network here; everything is pure and unit-tested.
import { findSensitive, maskSensitive } from './redact.mjs';
import { addRule, activeRules, validateCheck, EXPIRY_KINDS, STRENGTHS, DEPENDENCY_CONDITION } from './ledger.mjs';

// Phrasing that usually states a standing rule or convention. Kept in step with the coarser shell filter in
// hooks/prompt.sh, which must let through everything these match (a unit test checks it).
const RULE_PATTERNS = [
  /\b(always|never)\b/i,
  /\bfrom (now|here) on\b/i,
  /\bgoing forward\b/i,
  /\b(in|for|across) (this|the|our) (project|repo|repository|codebase|code base|app|monorepo)\b/i,
  /\bwe (use|prefer|don't|do not|avoid|stick to|always|never|keep)\b/i,
  /\bour (convention|rule|standard|style)\b/i,
  /\binstead of\b/i,
  /\b(prefer|avoid|stop using)\b/i,
  /\bmake sure (to|that|you|we)\b/i,
  /\b(must|mustn't|must not)\b/i,
  /\bshould(n't| not)? (always|never)\b/i,
  /\bremember (that|to)\b/i,
];

// "Use X", "Don't X", "Please use X" at the start of a sentence: an instruction rather than a remark.
const IMPERATIVE_START =
  /^(?:(?:also|and|oh|ok|okay|btw|so|but|please|pls|and please|also please)[,\s]+)*(use|don't|do not|dont|stop|avoid|prefer)\b/i;

// Remarks scoped to the moment. Design D16: no session-only or bypass rules, so these are dropped, never kept.
const TEMPORARY = [
  /\bfor now\b/i,
  /\b(right now|for the moment|for the time being|at the moment)\b/i,
  /\b(just )?this (once|one time|time)\b/i,
  /\bjust once\b/i,
  /\btemporar(y|ily)\b/i,
  /\bwhile (i|we|you)('m|'re| am| are)? ?(debug|test|try|fix|investigat|look|work)/i,
  /\buntil (i|we)\b/i,
  /\bfor (this|the) (session|turn|run|test run|task|debugging|demo)\b/i,
  /\b(today|tonight|for today)\b/i,
  /\b(quick|dirty) hack\b/i,
];

const normalise = (s) => String(s || '').replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"');

export function isTemporary(text) {
  const t = normalise(text);
  return TEMPORARY.some((re) => re.test(t));
}

export function isRuleLike(sentence) {
  const s = normalise(sentence).trim();
  return IMPERATIVE_START.test(s) || RULE_PATTERNS.some((re) => re.test(s));
}

/** Splits a prompt into sentences, roughly. Code blocks are left out: rules are said in prose. */
export function sentences(text) {
  return normalise(text)
    .replace(/```[\s\S]*?```/g, '\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// The plugin's own commands are handled by their skills; capture leaves them alone.
const OWN_COMMAND = /^\/(?:never-say-it-twice:)?(remember|forget|rules|approve-rules)\b/i;

/**
 * The rule-like, non-temporary sentences of a prompt. Empty means "not a candidate": the turn is not marked
 * and no model is called.
 */
export function candidateSentences(prompt) {
  const text = normalise(prompt).trim();
  if (!text || OWN_COMMAND.test(text)) return [];
  return sentences(text)
    .filter((s) => s.length <= 600 && isRuleLike(s) && !isTemporary(s))
    .slice(0, 8)
    .map(maskSensitive);
}

// ---- The background extraction -------------------------------------------------------------------------

export const EXTRACTION_SYSTEM_PROMPT = `You find lasting project rules in what a developer told their coding assistant.
Reply with a JSON array only, no prose, no code fence. Reply [] when there is none.
Each item: {"text": "<imperative rule, 20 words at most>", "why": "<the reason the user gave, or empty>", "scope": {"paths": [<repo-relative globs such as "src/api/**"; [] means the whole project>]}, "strength": "remind" | "block", "expiry": null | {"kind":"revisit","date":"YYYY-MM-DD"} | {"kind":"branch-merged","branch":"<name>"} | {"kind":"path-exists"|"path-gone","path":"<path>"} | {"kind":"dependency","package":"<name>","condition":"present|absent|>=<version>"}, "check": null | {"kind":"forbid-pattern","pattern":"<JavaScript regex that must not appear in added lines of files in scope>"} | {"kind":"forbid-command","pattern":"<JavaScript regex a shell command must not match>"}, "replaces": [<ids of existing rules this one changes or contradicts>], "quote": "<the user's words it comes from, 25 words at most>"}
Keep only standing instructions or conventions the USER stated for this project: how code is written, tools and libraries used or banned, commands, structure, process.
Leave out: one-off task requests ("fix this bug", "use X in this function"), questions, ideas Claude proposed, anything temporary ("for now", "while I debug", "just this once", "today"). Temporary remarks never become rules and never weaken a rule.
Use a path scope only when the user tied the rule to a folder or file kind. Strength is "remind"; use "block" only when the user called it a hard rule ("must never", "not allowed", "forbidden"). A plain "never" is "remind". Set expiry only when the user gave an end condition.
Add a check only when a short regex catches exactly what the rule forbids, e.g. "never use console.log in src" -> {"kind":"forbid-pattern","pattern":"console\\\\.log\\\\("}, "never use npm" -> {"kind":"forbid-command","pattern":"(^|[;&|]\\\\s*)npm\\\\s"}. Otherwise "check": null.
If an existing rule already says the same thing, leave it out. If the new rule changes or contradicts an existing one, list that rule's id in "replaces" and write the full new rule.
Never include secrets, keys, passwords, people's names, emails or other personal data.`;

const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

/** The user message for the extraction model. Everything in it is masked first. */
export function extractionRequest({ rules = [], recent = [], prompts = [], candidates = [], reply = '', today }) {
  const lines = [];
  lines.push(`Today: ${today}`);
  lines.push('', 'Existing rules (id, scope, text):');
  if (!rules.length) lines.push('(none)');
  for (const r of rules) lines.push(`- ${r.id} [${r.scope.paths.join(', ') || 'whole project'}] ${r.text}`);
  if (recent.length) {
    lines.push('', 'Earlier in the conversation (may be incomplete):');
    for (const m of recent) lines.push(`${m.role}: ${clip(maskSensitive(m.text), 500)}`);
  }
  lines.push('', "The user's message(s) this turn:");
  for (const p of prompts) lines.push(clip(maskSensitive(p), 2000));
  if (candidates.length) lines.push('', 'Sentences that look rule-like:', ...candidates.map((c) => `- ${maskSensitive(c)}`));
  if (reply) lines.push('', `Assistant's reply this turn: ${clip(maskSensitive(reply), 800)}`);
  return lines.join('\n');
}

/** Pulls the JSON array out of the model's answer. Anything unreadable means "no drafts". */
export function parseModelOutput(text) {
  if (typeof text !== 'string') return [];
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const arr = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(arr) ? arr.filter((d) => d && typeof d === 'object') : [];
  } catch {
    return [];
  }
}

const words = (s) => normalise(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function validExpiry(e) {
  if (!e || typeof e !== 'object' || !EXPIRY_KINDS.includes(e.kind)) return null;
  const need = { revisit: 'date', 'branch-merged': 'branch', 'path-exists': 'path', 'path-gone': 'path', dependency: 'package' };
  if (!e[need[e.kind]]) return null;
  if (e.kind === 'revisit' && !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) return null;
  if (e.kind === 'dependency' && !DEPENDENCY_CONDITION.test(String(e.condition || 'present').replace(/\s+/g, ''))) return null;
  return e;
}

function validCheck(c) {
  try {
    return validateCheck(c);
  } catch {
    return null; // a bad regex just makes it a prose rule
  }
}

/**
 * Turns raw model drafts into safe pending drafts: right shape, nothing temporary, nothing sensitive, no
 * duplicates of existing or already-pending rules, `replaces` only naming active rules (D19), and each one
 * accepted by the ledger's own validation. At most `max` drafts.
 */
export function cleanDrafts(raw, { ledger, pending = [], max = 5 } = {}) {
  const active = activeRules(ledger);
  const activeIds = new Set(active.map((r) => r.id));
  const seen = new Set([...active.map((r) => words(r.text)), ...pending.map((d) => words(d.text))]);
  const out = [];
  for (const d of raw) {
    if (out.length >= max) break;
    const text = String(d.text || '').trim().replace(/\s+/g, ' ');
    const quote = String(d.quote || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (!text || text.length > 300) continue;
    if (isTemporary(text) || isTemporary(quote)) continue;
    const draft = {
      text,
      why: String(d.why || '').trim().replace(/\s+/g, ' ').slice(0, 200),
      scope: { paths: Array.isArray(d.scope?.paths) ? d.scope.paths.map(String).filter(Boolean).slice(0, 10) : [] },
      strength: STRENGTHS.includes(d.strength) ? d.strength : 'remind',
      expiry: validExpiry(d.expiry),
      check: validCheck(d.check),
      replaces: [...new Set((Array.isArray(d.replaces) ? d.replaces : []).map(String).filter((id) => activeIds.has(id)))],
      quote,
    };
    if (findSensitive(JSON.stringify(draft)).length) continue; // never kept, not even as pending
    const key = words(text);
    if (seen.has(key)) continue;
    try {
      // Dry run against a copy: the same checks `nsit add` makes, so an approved draft always saves.
      addRule(structuredClone(ledger), { ...draft, via: 'capture' });
    } catch {
      continue;
    }
    seen.add(key);
    out.push(draft);
  }
  return out;
}
