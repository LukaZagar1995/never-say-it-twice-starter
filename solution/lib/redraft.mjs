// Background rewrite drafts for stale rules (design D17). Run by hooks/redraft.mjs, which session start starts
// detached and never waits for. When a script can't suggest a repoint (an identifier or a script went away, or
// git saw no move), one cheap model call (lib/model.mjs: no tools, masked input, NSIT_NESTED inside it) drafts a
// rewrite. The user still chooses: Approve applies it, Review lets them change it.
import { loadLedger, addRule } from './ledger.mjs';
import { findSensitive, maskSensitive } from './redact.mjs';
import { openRepo } from './repo.mjs';
import { identHits, knownRenames, repointFor } from './anchors.mjs';
import { inScope } from './checks.mjs';
import { callModel } from './model.mjs';
import { loadPending, updateItem, missingLabel } from './pending.mjs';

export const REWRITE_SYSTEM_PROMPT = `A coding project's rule names code that no longer exists. Rewrite the rule so it fits the project as it is now, keeping its intent.
Reply with one JSON object only, no prose, no code fence: {"text": "<imperative rule, 20 words at most>", "scope": {"paths": [<repo-relative globs; [] for the whole project>]}}.
If nothing in the project now matches what the rule was about, reply {"text": ""}.
Never include secrets, keys, passwords, people's names, emails or other personal data.`;

/** The user message for the rewrite model: the rule, what's missing, and what the project has now. Masked. */
export function rewriteRequest(repo, rule, missing) {
  const lines = [
    `Rule: ${rule.text}`,
    `Scope: ${rule.scope.paths.join(', ') || 'whole project'}`,
    rule.why ? `Why: ${rule.why}` : null,
    `No longer found: ${missingLabel(missing)}`,
  ].filter(Boolean);
  // Where things went, when git or a search can tell: the strongest hint for a rewrite.
  const moves = knownRenames(repo);
  for (const a of missing.filter((x) => x.kind === 'path' || x.kind === 'glob')) {
    const to = repointFor(repo, a, moves);
    if (to) lines.push(`Moved: ${to.from} -> ${to.to}`);
  }
  const ids = missing.filter((x) => x.kind === 'ident').map((x) => x.value);
  const hits = ids.length ? identHits(repo, ids) : null;
  for (const id of ids) {
    const where = (hits && hits.get(id)) || [];
    lines.push(where.length ? `\`${id}\` now appears in: ${[...new Set(where)].slice(0, 5).join(', ')}` : `\`${id}\` appears nowhere now`);
  }
  const files = (repo.files() || []).filter((f) => !f.startsWith('.claude/'));
  const near = files.filter((f) => inScope(rule.scope.paths, f)).slice(0, 40);
  lines.push('', `Files${rule.scope.paths.length ? ' in scope' : ''} now:`, ...(near.length ? near : files.slice(0, 40)).map((f) => `- ${f}`));
  if (missing.some((a) => a.kind === 'script')) {
    const pkg = repo.packageJson();
    const names = Object.keys((pkg.data && pkg.data.scripts) || {});
    lines.push('', `package.json scripts now: ${names.join(', ') || '(none)'}`);
  }
  return maskSensitive(lines.join('\n'));
}

/** The model's rewrite as a replacing rule's input, or null when unreadable, empty, sensitive or invalid. */
export function parseRewrite(answer, rule, ledger) {
  if (typeof answer !== 'string') return null;
  const s = answer.indexOf('{');
  const e = answer.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  let o;
  try {
    o = JSON.parse(answer.slice(s, e + 1));
  } catch {
    return null;
  }
  const text = String((o && o.text) || '').trim().replace(/\s+/g, ' ');
  if (!text) return null;
  const paths = Array.isArray(o.scope && o.scope.paths) ? o.scope.paths.map(String).filter(Boolean).slice(0, 10) : rule.scope.paths;
  const draft = { text, why: rule.why, scope: { paths }, strength: rule.strength, expiry: rule.expiry, check: rule.check };
  if (findSensitive(JSON.stringify(draft)).length) return null;
  try {
    addRule(structuredClone(ledger), { ...draft, replaces: [rule.id] });
  } catch {
    return null;
  }
  return draft;
}

/** Drafts rewrites for these stale items with the model, and stores each in its item. Fails soft per item. */
export function draftRewrites(root, dir, ids, { env = process.env, model = null } = {}) {
  const ledger = loadLedger(root);
  const repo = openRepo(root);
  const ask = model || ((req) => callModel(req, env, { systemPrompt: REWRITE_SYSTEM_PROMPT, timeout: 60_000 }));
  for (const id of ids) {
    const item = loadPending(dir, root).stale.find((s) => s.id === id);
    const rule = item && ledger.rules.find((r) => r.id === item.ruleId && r.status === 'active');
    if (!item || !rule) continue;
    let draft = null;
    try {
      draft = parseRewrite(ask(rewriteRequest(repo, rule, item.missing), env), rule, ledger);
    } catch {
      draft = null;
    }
    updateItem(dir, root, id, { drafting: null, ...(draft ? { suggestion: { action: 'rewrite', rule: draft, by: 'model' } } : {}) });
  }
}
