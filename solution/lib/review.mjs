// The model review of prose rules (design D11): rules a script can't check, reviewed by a cheap model against
// the diff at push / PR time only. Same headless call as capture (lib/model.mjs): Haiku, no tools, NSIT_NESTED=1,
// secrets masked, about 60 s at most. Only clear findings count; anything unreadable or late means "no findings".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { callModel } from './model.mjs';
import { maskSensitive } from './redact.mjs';
import { inScope } from './checks.mjs';

export const REVIEW_TIMEOUT_MS = 60_000;
const MAX_LINES = 600;
const MAX_CHARS = 40_000;

export const REVIEW_SYSTEM_PROMPT = `You check a code diff against a project's agreed rules before it is pushed.
You get the rules (id, the files they apply to, text, reason) and the lines the diff adds, as "file:line: text".
For every added line that might break a rule, write one item. Reply with a JSON array only, no prose, no code fence; [] when no line might.
Each item: {"id": "<rule id>", "file": "<file>", "line": <line number>, "line_does": "<what this line does, 12 words at most>", "rule_forbids": "<what the rule forbids, 12 words at most>", "violates": true | false, "reason": "<why it breaks the rule, 15 words at most>"}
"violates" is true only when the line itself clearly does what the rule forbids, in a file the rule applies to. Code that does what the rule asks for (uses the place, tool or pattern the rule points to) keeps the rule: false. Unsure: false.
Style preferences the rule doesn't state, missing tests or docs, and code that merely could be better never violate a rule.`;

/** The rules that apply to at least one changed file, and the changed lines they apply to. */
export function reviewScope(rules, added) {
  const applicable = rules.filter((r) => added.some((a) => inScope(r.scope.paths, a.file)));
  const lines = added.filter((a) => applicable.some((r) => inScope(r.scope.paths, a.file)));
  return { rules: applicable, lines };
}

/** The user message for the review model. Every line is masked first and the whole is capped. */
export function reviewRequest(rules, lines) {
  const out = ['Rules:'];
  for (const r of rules) {
    out.push(`- ${r.id} [${r.scope.paths.join(', ') || 'all files'}] ${maskSensitive(r.text)}${r.why ? ` (why: ${maskSensitive(r.why)})` : ''}`);
  }
  out.push('', 'Added lines:');
  let size = 0;
  let shown = 0;
  for (const a of lines) {
    const l = `${a.file}:${a.line}: ${maskSensitive(a.text).slice(0, 300)}`;
    if (shown >= MAX_LINES || size + l.length > MAX_CHARS) break;
    out.push(l);
    size += l.length;
    shown++;
  }
  if (shown < lines.length) out.push(`(${lines.length - shown} more added lines not shown)`);
  return out.join('\n');
}

/**
 * Clear findings only: marked "violates": true, a known prose rule, a changed file in its scope.
 * [{ rule, file, line, text, reason }].
 */
export function parseFindings(answer, rules, lines) {
  if (typeof answer !== 'string') return [];
  const start = answer.indexOf('[');
  const end = answer.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let arr;
  try {
    arr = JSON.parse(answer.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const f of arr.slice(0, 20)) {
    if (!f || typeof f !== 'object' || f.violates !== true) continue;
    const rule = rules.find((r) => r.id === f.id);
    const file = String(f.file || '');
    if (!rule || !inScope(rule.scope.paths, file)) continue;
    const atLine = lines.find((a) => a.file === file && a.line === Number(f.line));
    const inFile = lines.find((a) => a.file === file);
    if (!inFile) continue; // a file the diff doesn't touch: not a finding about this push
    const hit = atLine || inFile;
    out.push({
      rule,
      file,
      line: atLine ? atLine.line : null,
      text: hit.text,
      reason: maskSensitive(String(f.reason || hit.text)).slice(0, 120),
    });
  }
  return out;
}

/**
 * Reviews the added lines against the prose rules. Same diff and rules as an earlier review (a push, then
 * `gh pr create`): the cached answer, no second call. Returns findings; [] on any failure (fail open).
 */
export function proseReview({ rules, added, dir = null, env = process.env, model = null }) {
  const { rules: applicable, lines } = reviewScope(rules, added);
  if (!applicable.length || !lines.length) return [];
  const request = reviewRequest(applicable, lines);
  const key = crypto.createHash('sha1').update(request).digest('hex').slice(0, 20);
  const cache = dir ? path.join(dir, 'reviews', `${key}.json`) : null;
  let answer = null;
  if (cache) {
    try {
      answer = JSON.parse(fs.readFileSync(cache, 'utf8')).answer;
    } catch {
      answer = null;
    }
  }
  if (answer == null) {
    const timeout = Number(env.NSIT_REVIEW_TIMEOUT_MS) || REVIEW_TIMEOUT_MS;
    answer = (model || ((req) => callModel(req, env, { systemPrompt: REVIEW_SYSTEM_PROMPT, timeout })))(request, env);
    if (answer == null) return [];
    if (cache) {
      try {
        fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
        fs.writeFileSync(cache, JSON.stringify({ at: new Date().toISOString(), answer: String(answer).slice(0, 20_000) }), { mode: 0o600 });
      } catch {
        /* no cache: fine */
      }
    }
  }
  return parseFindings(answer, applicable, lines);
}
