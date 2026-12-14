// Session start (design D16, D17, D4): the logic behind hooks/session.sh. Local scripts only, no network, no
// model on this path (a rewrite draft for a stale rule is started in the background and never waited for).
//   1. Expiry: a rule whose agreed end condition is met expires at once (D16: the condition was approved with
//      the rule). It leaves the generated files, keeps its ledger history, and Claude gets a one-line notice.
//   2. Revisit dates that came: "still valid? keep / change / expire" items in the approval batch.
//   3. Anchors: from this machine's cache, worked out for rules that have none yet, then checked; a rule whose
//      anchors went away is a stale item in the batch (repoint / rewrite / expire), with a scripted repoint when
//      git saw the path move.
//   4. Other branches (P8, local refs only, no network): rules this branch adds that another pending branch adds
//      too, word for word, become "use theirs / merge / keep both / drop mine" items in the batch. After a merge,
//      rules that may contradict each other are judged by a model in the background (P3).
// Session start never rewrites the ledger (P6): an expiry is an added event file. The one exception is the
// one-time conversion of a version 1 ledger (P12).
// Adds nothing to the session when nothing expired, went stale or is due (D4).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectRoot } from './git.mjs';
import { loadLedger, saveLedger, ledgerPath, activeRules, expireRule, ledgerVersionOf, LEDGER_VERSION, LedgerTooNewError } from './ledger.mjs';
import { renderAll, estimateTokens } from './render.mjs';
import { openRepo } from './repo.mjs';
import { checkExpiry, loadTips, saveTips } from './expiry.mjs';
import { attachAnchors, identHits, checkAnchors, knownRenames, suggestRepoint } from './anchors.mjs';
import {
  loadPending, addItems, removeItems, updateItem, markOffered, pendingContext, FULL,
} from './pending.mjs';
import { checkBranches, unjudgedMergedPairs, markJudging, startJudging } from './branches.mjs';

const NESTED_ENV = 'NSIT_NESTED'; // as lib/model.mjs, which isn't imported here: session start stays light

export const SESSION_START_BUDGET = 300; // tokens (D4), about four characters each
const TIGHTER = [FULL, { items: 2, clip: 50 }, { items: 1, clip: 40 }];
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const staleKey = (ruleId, missing) => `stale:${ruleId}:${missing.map((a) => `${a.kind}=${a.value}`).sort().join('|')}`;

/** A rule's stale finding as a batch item, with a scripted repoint when there is one. */
function staleItem(repo, rule, missing, renames) {
  const sug = suggestRepoint(repo, rule, missing, renames());
  return {
    ruleId: rule.id,
    text: rule.text,
    missing,
    key: staleKey(rule.id, missing),
    suggestion: sug ? { action: 'repoint', map: sug.map, rule: sug.rule } : null,
  };
}

/**
 * Runs every session-start check on the project at `root`. Never rewrites the ledger, except to convert a
 * version 1 ledger once; a rule that expired adds an event file and regenerates the generated files. Returns:
 *   { expired: [{ rule, reason }], stale: [items added], revisits: [items added], drafting: [ids], converted }.
 * Options: now, dir (the plugin's data folder; without it, nothing goes into the batch), draft (false: no
 * background model call).
 */
export function sweep(root, { dir = null, now = new Date(), draft = true } = {}) {
  const result = { expired: [], stale: [], revisits: [], drafting: [], backfilled: 0, converted: false };
  const ledger = loadLedger(root);
  const repo = openRepo(root);
  if (ledger.converted) {
    // P12: the one-time conversion. Same rules and ids; counts and expiry into events/, anchors into the cache.
    attachAnchors(ledger, { dir, root });
    saveLedger(root, ledger);
    renderAll(root, ledger);
    result.converted = true;
  }
  const today = now.toISOString().slice(0, 10);

  // 1. Expiry, and 2. revisit dates.
  const tips = loadTips(dir, root);
  const due = [];
  for (const rule of activeRules(ledger)) {
    if (!rule.expiry) continue;
    const res = checkExpiry(repo, rule, { today, tips });
    if (res.state === 'expired') {
      expireRule(ledger, rule.id, { reason: `expiry condition met: ${res.reason}`, now });
      result.expired.push({ rule, reason: res.reason });
    } else if (res.state === 'revisit') {
      due.push({ ruleId: rule.id, text: rule.text, date: rule.expiry.date, key: `revisit:${rule.id}:${rule.expiry.date}` });
    }
  }
  saveTips(dir, root, tips);

  if (result.expired.length) {
    saveLedger(root, ledger); // the expired events only: the ledger's bytes don't change
    renderAll(root, ledger);
  }
  // 3. Anchors: from the cache; worked out (and cached) for rules that have none here yet.
  result.backfilled = attachAnchors(ledger, { dir, root, repo });

  const active = activeRules(ledger);
  const activeIds = new Set(active.map((r) => r.id));
  const findings = [];
  const anchored = active.filter((r) => Array.isArray(r.anchors) && r.anchors.length);
  const idents = anchored.flatMap((r) => r.anchors.filter((a) => a.kind === 'ident').map((a) => a.value));
  const hits = idents.length ? identHits(repo, idents) : null;
  let renames = null;
  const lazyRenames = () => (renames ??= knownRenames(repo));
  const waiting = dir ? loadPending(dir, root, { now }) : null;
  const waitingKeys = new Set(waiting ? waiting.stale.map((s) => s.key) : []);
  for (const rule of anchored) {
    const { missing } = checkAnchors(repo, rule, rule.anchors, { hits });
    if (!missing.length) continue;
    const key = staleKey(rule.id, missing);
    findings.push(key);
    if (!waitingKeys.has(key)) result.stale.push(staleItem(repo, rule, missing, lazyRenames));
  }
  if (!dir) return result;

  // Items that no longer hold: the rule changed or left, the anchor came back, the revisit was handled.
  const dueKeys = new Set(due.map((d) => d.key));
  const findingKeys = new Set(findings);
  // (Only stale and revisit items: other branches' items are pruned by checkBranches below.)
  removeItems(dir, root, {
    keep: (i) =>
      !/^[sd]/.test(i.id) || (activeIds.has(i.ruleId) && (i.id.startsWith('s') ? findingKeys.has(i.key) : dueKeys.has(i.key))),
  });

  // A draft that never came back (the background process was stopped): the item just needs a choice.
  for (const s of loadPending(dir, root, { now }).stale) {
    if (s.drafting && now - Date.parse(s.drafting) > 10 * 60e3) updateItem(dir, root, s.id, { drafting: null });
  }

  // 4. Other pending branches, local refs only, no model (P8): word-for-word duplicates go into the batch now;
  //    similar pairs wait for the push, where a model judges them. Then pairs of rules that met in a merge (P3).
  try {
    checkBranches(root, { dir, now, ledger });
  } catch {
    /* fail open */
  }
  try {
    const pairs = unjudgedMergedPairs(root, ledger, dir, now);
    if (pairs.length && draft) {
      markJudging(root, dir, pairs, now);
      result.judging = pairs.length;
    }
  } catch {
    /* fail open */
  }

  result.revisits = addItems(dir, root, 'd', due, { now });
  const toDraft = result.stale.map((s) => (s.suggestion || !draft ? s : { ...s, drafting: now.toISOString() }));
  result.stale = addItems(dir, root, 's', toDraft, { now });
  result.drafting = result.stale.filter((s) => s.drafting).map((s) => s.id);
  return result;
}

// ---- What Claude is told --------------------------------------------------------------------------------

export const CONVERTED_NOTICE =
  'never-say-it-twice converted .claude/never-say-it-twice/ledger.json to format 2 (one rule per line; counts in events/), a one-time change to commit with the next commit. Tell the user in one line.';

export const tooNewNotice = (version) =>
  `never-say-it-twice: this project's rules ledger is format ${version}, newer than this plugin understands. Rules were not checked and nothing was changed. Tell the user in one line to update the never-say-it-twice plugin.`;

/** One line per expired rule, then one line on the CLAUDE.md this session already loaded. */
export function expiredNotice(expired, caps = FULL) {
  if (!expired.length) return '';
  const lines = expired
    .slice(0, caps.items)
    .map(({ rule, reason }) => `never-say-it-twice: rule ${rule.id} "${clip(rule.text, caps.clip + 20)}" expired (${reason}). It no longer applies.`);
  if (expired.length > caps.items) lines.push(`…and ${expired.length - caps.items} more expired (nsit list --all).`);
  lines.push(
    'CLAUDE.md and .claude/rules/never-say-it-twice/ no longer list expired rules; a copy loaded earlier this session is out of date. Tell the user in one line.'
  );
  return lines.join('\n');
}

/**
 * SessionStart. Returns the context to add: '' when nothing expired, went stale or is due (D4).
 * Options: now; draft (false: no background model call); spawnDraft (tests).
 */
export function onSessionStart(input, env = process.env, { now = new Date(), draft = true, spawnDraft = startDrafts, spawnJudge = startJudging } = {}) {
  if (env[NESTED_ENV]) return '';
  const root = env.NSIT_ROOT || projectRoot((input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd());
  if (!fs.existsSync(ledgerPath(root))) return '';
  const dir = env.CLAUDE_PLUGIN_DATA || null;
  // A ledger newer than this plugin: leave it untouched, check nothing, say so in one line (P12).
  if (ledgerVersionOf(root) > LEDGER_VERSION) return tooNewNotice(ledgerVersionOf(root));
  let found;
  try {
    found = sweep(root, { dir, now, draft: draft && !env.NSIT_NO_MODEL });
  } catch (err) {
    if (err instanceof LedgerTooNewError) return tooNewNotice(err.version);
    throw err;
  }
  if (found.drafting.length) {
    try {
      spawnDraft(root, dir, found.drafting, env);
    } catch {
      /* fail open: the item just has no drafted rewrite */
    }
  }
  if (found.judging) {
    try {
      spawnJudge(root, dir, env);
    } catch {
      /* fail open: asked again at a later session start */
    }
  }
  let pending = null;
  if (dir && input && input.session_id) {
    const p = loadPending(dir, root, { now });
    if ((p.stale.length || p.revisits.length || p.branches.length || p.merged.length) && !p.offered[input.session_id]) {
      markOffered(dir, root, input.session_id, now);
      pending = p;
    }
  }
  // Spelled out in full when it fits the budget; fewer, shorter lines when it doesn't.
  let text = '';
  for (const caps of TIGHTER) {
    text = [found.converted ? CONVERTED_NOTICE : '', expiredNotice(found.expired, caps), pending && pendingContext(pending.drafts, pending.violations, pending, caps)]
      .filter(Boolean)
      .join('\n');
    if (estimateTokens(text) <= SESSION_START_BUDGET) break;
  }
  return text;
}

// ---- Background rewrite drafts (D17) --------------------------------------------------------------------

/** Starts lib/redraft.mjs in a detached background process: the session start never waits for it. */
export function startDrafts(root, dir, ids, env = process.env) {
  if (!dir || !ids.length || env[NESTED_ENV]) return;
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'redraft.mjs');
  const child = spawn(process.execPath, [script, root, dir, ...ids], { detached: true, stdio: 'ignore', env });
  child.unref();
}
