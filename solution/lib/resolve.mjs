// `nsit resolve` (design P11b): when a git merge, pull or rebase stops on the rule files, merge them rule by rule.
//   ledger.json   from git's three index stages (base, ours, theirs): a rule changed on one side only takes that
//                 side; a rule added on either side is kept; the same rule changed differently on both sides is a
//                 real conflict, shown to the user and never guessed (`--ours <id>` / `--theirs <id>` settle it).
//                 Either side may still be format 1: it is converted the same way session start would.
//   events/       add-only files: both sides' files are kept.
//   CLAUDE.md     the user's own text is merged normally (`git merge-file`); the generated block is rewritten
//                 from the merged ledger. If the user's own text conflicts, its markers stay for them to fix.
//   .claude/rules/never-say-it-twice/   regenerated from the merged ledger.
// Then `git add` on everything it resolved. Local git only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  LEDGER_REL, LEDGER_VERSION, LedgerTooNewError, parseLedgerText, convertV1, storedRule, ruleText, formatLedger,
  loadLedger, activeRules,
} from './ledger.mjs';
import { EVENTS_REL, writeEvent } from './events.mjs';
import { START, END, RULES_DIR_REL, claudeBlock, renderAll } from './render.mjs';
import { runGit } from './repo.mjs';
import { readBlobs } from './branches.mjs';
import { projectRoot } from './git.mjs';

/** A ledger's text as { rules: Map id -> stored rule, events: conversion events }. Empty for null. */
export function ledgerOfText(text) {
  if (text == null || !String(text).trim()) return { rules: new Map(), events: [] };
  const parsed = parseLedgerText(text);
  if (parsed.version > LEDGER_VERSION) throw new LedgerTooNewError(parsed.version);
  if (parsed.version < LEDGER_VERSION) {
    const c = convertV1(parsed);
    return { rules: new Map(c.ledger.rules.map((r) => [r.id, storedRule(r)])), events: c.events };
  }
  return { rules: new Map(parsed.rules.map((r) => [r.id, storedRule(r)])), events: [] };
}

/**
 * Three-way merge, rule by rule. Each argument is a Map id -> stored rule. `take`: id -> 'ours' | 'theirs' for
 * rules the user settled. Returns { rules: Map, conflicts: [{ id, base, ours, theirs }] } (rules in conflict are
 * left out of `rules`).
 */
export function mergeRules(base, ours, theirs, take = {}) {
  const rules = new Map();
  const conflicts = [];
  const ids = [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].sort();
  for (const id of ids) {
    const [b, o, t] = [base.get(id), ours.get(id), theirs.get(id)];
    const [bt, ot, tt] = [b, o, t].map((r) => (r ? ruleText(r) : null));
    let pick;
    if (ot === tt) pick = o;
    else if (ot === bt) pick = t;
    else if (tt === bt) pick = o;
    else if (take[id] === 'ours') pick = o;
    else if (take[id] === 'theirs') pick = t;
    else {
      conflicts.push({ id, base: b || null, ours: o || null, theirs: t || null });
      continue;
    }
    if (pick) rules.set(id, pick);
  }
  return { rules, conflicts };
}

function gitIn(top, args, opts = {}) {
  return execFileSync('git', args, { cwd: top, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, ...opts });
}

/** The user's own CLAUDE.md text with the generated block replaced by one marker line. */
const MARK = '<!-- never-say-it-twice:block -->';
export function stripBlock(content) {
  const s = content.indexOf(START);
  const e = content.indexOf(END);
  if (s === -1 || e < s) return content;
  return content.slice(0, s) + MARK + content.slice(e + END.length);
}

/** Merges three versions of the user's own CLAUDE.md text with `git merge-file`. { text, conflicts }. */
export function mergeUserText(top, base, ours, theirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-resolve-'));
  try {
    const files = ['ours', 'base', 'theirs'].map((n) => path.join(dir, n));
    fs.writeFileSync(files[0], ours);
    fs.writeFileSync(files[1], base);
    fs.writeFileSync(files[2], theirs);
    try {
      return { text: gitIn(top, ['merge-file', '-p', '-L', 'ours', '-L', 'base', '-L', 'theirs', ...files]), conflicts: 0 };
    } catch (err) {
      if (err && typeof err.status === 'number' && err.status > 0 && err.stdout != null) return { text: String(err.stdout), conflicts: err.status };
      throw err;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Puts the freshly generated block where the marker is (or at the end), like render.mjs applyClaudeBlock. */
function placeBlock(text, block) {
  if (text.includes(MARK)) {
    const [before, after] = [text.slice(0, text.indexOf(MARK)).replace(/\n+$/, ''), text.slice(text.indexOf(MARK) + MARK.length).replace(/^\n+/, '')];
    const parts = [before, block, after].filter(Boolean);
    return parts.length ? parts.join('\n\n') + '\n' : '';
  }
  if (!block) return text;
  return (text.replace(/\n+$/, '') ? text.replace(/\n+$/, '') + '\n\n' : '') + block + '\n';
}

const describe = (r) => (r ? `${r.status === 'active' ? '' : `[${r.status}] `}${r.text}${r.scope && r.scope.paths.length ? ` (in ${r.scope.paths.join(', ')})` : ''}` : '(removed)');

/**
 * Resolves the rule files of an unfinished merge, pull or rebase in the project at `root`. Options: take
 * (id -> 'ours' | 'theirs'). Returns
 *   { active: false } when no rule file is unmerged, else
 *   { active: true, ledger: 'merged' | 'conflict' | 'clean', conflicts, claudeMd: 'merged' | 'conflict' | null,
 *     staged: [paths], others: [other unmerged paths] }.
 */
export function resolveMerge(root, { take = {} } = {}) {
  const info = (runGit(['rev-parse', '--show-toplevel', '--show-prefix'], root) || '').split('\n');
  const top = info[0];
  if (!top) return { active: false };
  const prefix = info[1] || '';
  const rel = {
    ledger: prefix + LEDGER_REL,
    claude: prefix + 'CLAUDE.md',
    rules: prefix + RULES_DIR_REL,
    events: prefix + EVENTS_REL,
  };
  const unmerged = (runGit(['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U', '-z'], top) || '').split('\0').filter(Boolean);
  const ours = (f) => f === rel.ledger || f === rel.claude || f.startsWith(rel.rules + '/') || f.startsWith(rel.events + '/');
  const mine = unmerged.filter(ours);
  const result = { active: mine.length > 0, ledger: 'clean', conflicts: [], claudeMd: null, staged: [], others: unmerged.filter((f) => !ours(f)) };
  if (!mine.length) return result;
  const stage = (f) => {
    const specs = [1, 2, 3].map((n) => `:${n}:${f}`);
    const blobs = readBlobs(top, specs);
    return specs.map((s) => blobs.get(s) ?? null);
  };

  // 1. The ledger, rule by rule.
  if (mine.includes(rel.ledger)) {
    const [b, o, t] = stage(rel.ledger).map(ledgerOfText);
    const merged = mergeRules(b.rules, o.rules, t.rules, take);
    if (merged.conflicts.length) {
      result.ledger = 'conflict';
      result.conflicts = merged.conflicts;
      return result; // nothing is written until every rule is settled
    }
    const ledger = { version: LEDGER_VERSION, rules: [...merged.rules.values()] };
    fs.writeFileSync(path.join(top, rel.ledger), formatLedger(ledger));
    for (const e of [...b.events, ...o.events, ...t.events]) writeEvent(root, e, { stable: true });
    result.ledger = 'merged';
    result.staged.push(rel.ledger);
  }

  // 2. Event files that both sides added under the same name with different contents: keep both.
  for (const f of mine.filter((x) => x.startsWith(rel.events + '/'))) {
    const [, o, t] = stage(f);
    if (o != null) fs.writeFileSync(path.join(top, f), o);
    if (t != null && t !== o) {
      const extra = f.replace(/-[0-9a-f]{6}\.json$/, `-${crypto.randomBytes(3).toString('hex')}.json`);
      fs.writeFileSync(path.join(top, extra === f ? f.replace(/\.json$/, '-2.json') : extra), t);
    }
  }

  // 3. CLAUDE.md: the user's text merged normally, the block regenerated.
  const ledger = loadLedger(root);
  const block = claudeBlock(activeRules(ledger).filter((r) => r.scope.paths.length === 0));
  if (mine.includes(rel.claude)) {
    const [b, o, t] = stage(rel.claude).map((x) => stripBlock(x || ''));
    const merged = mergeUserText(top, b, o, t);
    fs.writeFileSync(path.join(top, rel.claude), placeBlock(merged.text, block));
    result.claudeMd = merged.conflicts ? 'conflict' : 'merged';
  }

  // 4. Every generated file from the merged ledger, then `git add` what is resolved.
  renderAll(root, ledger);
  const known = (p) => fs.existsSync(path.join(top, p)) || Boolean((runGit(['ls-files', '--', p], top) || '').trim());
  const add = [rel.ledger, rel.events, rel.rules].filter(known);
  if (result.claudeMd !== 'conflict' && known(rel.claude)) add.push(rel.claude);
  try {
    gitIn(top, ['add', '-A', '--', ...add]);
    result.staged = [...new Set([...result.staged, ...add])];
  } catch {
    result.staged = [];
  }
  return result;
}

/** What to tell the user or Claude, in a few lines. */
export function resolveReport(r, { forClaude = false } = {}) {
  if (!r.active) return forClaude ? '' : 'No rule file is waiting to be merged.';
  const lines = [];
  if (r.ledger === 'conflict') {
    lines.push(`never-say-it-twice: ${r.conflicts.length} rule(s) were changed differently on both sides. Nothing was written; ask the user which to keep:`);
    for (const c of r.conflicts.slice(0, 5)) {
      lines.push(`- ${c.id}: ours: ${describe(c.ours)} | theirs: ${describe(c.theirs)}`);
    }
    const ids = r.conflicts.map((c) => c.id);
    lines.push(`Then run \`nsit resolve --ours ${ids[0]}\` or \`nsit resolve --theirs ${ids[0]}\`${ids.length > 1 ? ' (one flag per rule)' : ''}.`);
    return lines.join('\n');
  }
  lines.push(`never-say-it-twice merged the rule files rule by rule and staged them (${r.staged.join(', ') || 'nothing to stage'}).`);
  if (r.claudeMd === 'conflict') lines.push("CLAUDE.md: the rules block is regenerated, but the user's own text conflicts too: fix the marked lines, then `git add CLAUDE.md`.");
  if (r.others.length) lines.push(`Still conflicted, not rule files: ${r.others.slice(0, 5).join(', ')}${r.others.length > 5 ? ', …' : ''}.`);
  else if (forClaude) lines.push('No other conflicts: continue the merge, pull or rebase (`git commit --no-edit`, or `git rebase --continue`).');
  return lines.join('\n');
}

/**
 * The PostToolUse(Failure) hook after a `git merge`, `pull` or `rebase` that stopped on conflicts: resolves the
 * rule files at once and returns the note for Claude, or '' when no rule file was conflicted. Fails open.
 */
export function onConflict(input, env = process.env) {
  if (env.NSIT_NESTED) return '';
  try {
    const root = env.NSIT_ROOT || projectRoot((input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd());
    if (!fs.existsSync(path.join(root, LEDGER_REL))) {
      // The ledger may be conflicted as an add/add with no ledger in the working tree's root yet: still try.
      const unmerged = runGit(['diff', '--name-only', '--diff-filter=U'], root) || '';
      if (!unmerged.includes(LEDGER_REL)) return '';
    }
    return resolveReport(resolveMerge(root), { forClaude: true });
  } catch {
    return '';
  }
}
