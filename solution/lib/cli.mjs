// nsit: the plugin's command line. Skills call it; people can too.
//   nsit add [--dry-run] [--json '<rule json>']   add a rule (JSON on stdin if --json is left out)
//   nsit list [--json] [--all]                    the current rules, grouped by where they apply
//   nsit forget <id> [--reason "..."]             retire a rule (kept in the ledger as history)
//   nsit render                                   regenerate CLAUDE.md's block and the scoped rule files
//   nsit where                                    print the project folder and ledger path
//   nsit pending list [--json]                    the batch: captured rules (p1…) and recorded violations (v1…)
//   nsit pending approve [p1 v1 ...]              save rules, write violations into the ledger (all when no ids)
//   nsit pending discard [p1 v1 ...]              drop rules; keep violations on this machine only (all when no ids)
//   nsit pending repoint <s1> [from=to ...]       a stale rule: replace it with its paths moved (git's suggestion)
//   nsit pending rewrite <s1|d1> [--json '<rule>'] replace a stale or revisited rule (the drafted rewrite if none given)
//   nsit pending expire <s1|d1>                   expire a stale or revisited rule (kept in the ledger as history)
//   nsit pending keep <d1>                        a revisited rule is still valid: keep it, no more reminder
//   nsit pending theirs|merge|both|drop <b1>      another branch adds it too: their entry / one wording (--text) / both / drop mine
//   nsit pending keep <c1> <rule id>              two rules that met in a merge: keep this one, retire the other
//   nsit pending merge <c1> [--text "…"]          …or replace both with one wording; `both <c1>` keeps both
//   nsit check [--staged]                         run the scripted checks on the uncommitted (or staged) changes
//   nsit sweep                                    run the session-start checks now: expiry, revisit dates, stale rules
//   nsit rules-page [--open]                      the visual rules page: one local HTML file, no network (outside the project)
//   nsit export-checks [--ci] [--apply]           preview (then write) a check script + pre-commit hook that work without Claude
//   nsit export-checks --remove                   take never-say-it-twice's part out of the pre-commit hook
//   nsit export-checks --merge-driver [--apply]   also a git merge driver for the ledger (.gitattributes + git config)
//   nsit resolve [--ours <id>] [--theirs <id>]    a merge / pull / rebase stopped on the rule files: merge them rule by rule
//   nsit pr-summary                               the rules this branch adds, changes or retires, for the PR description
//   nsit branches                                 rules other pending branches add that overlap this branch's
// Exit codes: 0 ok, 1 error, 2 refused because it held a secret or personal data, 3 `check` found a violation.
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot, gitInfo } from './git.mjs';
import {
  loadLedger, saveLedger, addRule, forgetRule, expireRule, keepRevisited, recordViolation, activeRules, ledgerPath,
  originLabel, sessionFromEnv, LEDGER_REL,
} from './ledger.mjs';
import { renderAll, ruleLine, claudeBlock, estimateTokens, PROJECT_RULES_SOFT_CAP } from './render.mjs';
import { SensitiveContentError } from './redact.mjs';
import {
  dataDir, loadPending, removePending, removeViolations, keepViolationsLocal, localViolationCounts, removeItems,
  dismissItems, missingLabel,
} from './pending.mjs';
import { openRepo } from './repo.mjs';
import { recordAnchors, repointRule, cacheAnchors, attachAnchors } from './anchors.mjs';
import { applyBranchChoice, applyMergedChoice, recordDecision, prSummary, checkBranches, ruleSig } from './branches.mjs';
import { resolveMerge, resolveReport } from './resolve.mjs';
import { sweep } from './session.mjs';
import { patternRules, patternViolations, violationReport, isOwnFile } from './checks.mjs';
import { stagedAdded, workingAdded } from './checkpoint.mjs';
import { buildPage, writePage, openFile } from './page.mjs';
import { exportPlan, describePlan, applyPlan, removeHook, CHECK_SCRIPT_REL } from './export.mjs';

const STALE_NOTE =
  'CLAUDE.md and .claude/rules/never-say-it-twice/ are regenerated and up to date; ' +
  'any copy loaded earlier in this session is out of date. Nothing to edit by hand.';

/** The usage lines at the top of this file, for `nsit help` and `nsit pending help`. */
const USAGE = (() => {
  try {
    const head = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n');
    return ['Usage:', ...head.filter((l) => /^\/\/ {3}nsit /.test(l)).map((l) => l.slice(3))].join('\n');
  } catch {
    return 'Usage: nsit <add|list|forget|render|where|pending|check|sweep>';
  }
})();

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && ['ours', 'theirs'].includes(key)) {
        flags[key] = [...(Array.isArray(flags[key]) ? flags[key] : []), next];
        i++;
      } else if (next !== undefined && !next.startsWith('--') && ['json', 'reason', 'text'].includes(key)) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function scopeLabel(rule) {
  return rule.scope.paths.length ? rule.scope.paths.join(', ') : 'whole project';
}

function expiryLabel(e) {
  if (!e) return null;
  switch (e.kind) {
    case 'revisit': return `revisit on ${e.date}`;
    case 'branch-merged': return `until ${e.branch} is merged`;
    case 'path-exists': return `until ${e.path} exists`;
    case 'path-gone': return `until ${e.path} is gone`;
    case 'dependency': return `until ${e.package} ${e.condition || 'changes'}`;
    default: return e.kind;
  }
}


function checkLabel(c) {
  if (!c) return null;
  const re = `/${c.pattern}/${c.flags || ''}`;
  return c.kind === 'forbid-pattern' ? `checked: ${re} must not be added` : `checked: commands must not match ${re}`;
}

function budgetLine(summary) {
  const cap = summary.overSoftCap
    ? ` Over ${PROJECT_RULES_SOFT_CAP} whole-project rules: narrow some to the folders they're for.`
    : '';
  return (
    `Always loaded: ${summary.projectRules} rule(s), ~${summary.alwaysLoadedTokens} tokens. ` +
    `Loaded only with matching files: ${summary.scopedRules} rule(s) in ${summary.scopedFiles} file(s).${cap}`
  );
}

/**
 * Saves the ledger and regenerates the generated files. A format 1 ledger loaded by this command is converted
 * on the way (P12): its anchors go into this machine's cache first.
 */
function persist(root, ledger) {
  if (ledger.converted) attachAnchors(ledger, { dir: dataDir({ root }), root });
  saveLedger(root, ledger);
  return renderAll(root, ledger);
}

function cmdAdd(root, flags) {
  const raw = typeof flags.json === 'string' ? flags.json : readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error('nsit add needs the rule as JSON, on stdin or with --json');
  }
  const ledger = loadLedger(root);
  const rule = addRule(ledger, input, { git: { ...gitInfo(root), session: sessionFromEnv() } });
  const replaced = ledger.rules.filter((r) => r.replacedBy === rule.id);
  if (flags['dry-run']) {
    console.log(`Would remember: ${ruleLine(rule).replace(/ \[r[0-9a-f]+\]$/, '')}`);
    console.log(`  applies to: ${scopeLabel(rule)}${rule.expiry ? ` · ${expiryLabel(rule.expiry)}` : ''}`);
    console.log(`  ${checkLabel(rule.check) || 'prose rule: reviewed by a model at push / PR'}`);
    for (const r of replaced) console.log(`  replaces: ${ruleLine(r)}`);
    return;
  }
  const summary = persist(root, ledger);
  cacheAnchors(dataDir({ root }), root, rule, recordAnchors(openRepo(root), rule));
  console.log(`📌 Remembered [${rule.id}] for ${scopeLabel(rule)}: ${rule.text}`);
  for (const r of replaced) console.log(`   Replaced [${r.id}]: ${r.text}. It no longer applies, in this session too.`);
  console.log(`   ${budgetLine(summary)}`);
  console.log(`   ${STALE_NOTE}`);
}

function cmdList(root, flags) {
  if (flags.open) return cmdRulesPage(root, flags);
  const ledger = loadLedger(root);
  const local = localViolationCounts(dataDir({ root }), root);
  const rules = flags.all ? ledger.rules : activeRules(ledger);
  if (flags.json) {
    console.log(JSON.stringify({ ledger: LEDGER_REL, rules }, null, 2));
    return;
  }
  if (!rules.length) {
    console.log('No rules yet. Use /remember to add one.');
    return;
  }
  const groups = new Map();
  for (const r of rules) {
    const key = scopeLabel(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) =>
    a === 'whole project' ? -1 : b === 'whole project' ? 1 : a.localeCompare(b)
  );
  for (const [scope, group] of ordered) {
    const when = scope === 'whole project' ? 'always loaded' : 'loaded with matching files';
    console.log(`${scope} (${when})`);
    for (const r of group) {
      const status = r.status === 'active' ? '' : ` [${r.status}]`;
      const strength = r.strength === 'block' ? ' · hard rule' : '';
      console.log(`  [${r.id}] ${r.text}${status}`);
      if (r.why) console.log(`      why: ${r.why}`);
      const exp = expiryLabel(r.expiry);
      console.log(`      from: ${originLabel(r.origin)}${strength}${exp ? ` · ${exp}` : ''}`);
      const chk = checkLabel(r.check);
      const here = local.get(r.id) || 0;
      const total = (r.violations || 0) + here;
      const broken = total ? `broken ${total} time(s)${here ? ` (${here} on this machine only, not in the ledger yet)` : ''}` : null;
      if (chk || broken) console.log(`      ${[chk, broken].filter(Boolean).join(' · ')}`);
    }
  }
  const active = activeRules(ledger);
  const project = active.filter((r) => !r.scope.paths.length);
  const scoped = active.length - project.length;
  const tokens = estimateTokens(claudeBlock(project));
  console.log(
    `\n${project.length} always-loaded rule(s), ~${tokens} tokens per session; ${scoped} loaded only where they apply.`
  );
}

function cmdForget(root, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('Usage: nsit forget <id> [--reason "..."]');
  const ledger = loadLedger(root);
  const rule = forgetRule(ledger, id, { reason: typeof flags.reason === 'string' ? flags.reason : '' });
  const summary = persist(root, ledger);
  console.log(`🗑  Forgot [${rule.id}]: ${rule.text}. It no longer applies, in this session too.`);
  console.log(`   ${budgetLine(summary)}`);
  console.log(`   ${STALE_NOTE}`);
}

/** A stale or revisit item in one line, for `nsit pending list`. */
function itemLines(item, ledger) {
  const r = ledger.rules.find((x) => x.id === item.ruleId);
  const head = `  [${item.id}] [${item.ruleId}] ${r ? r.text : item.text}`;
  if (item.id.startsWith('d')) return [head, `      revisit date ${item.date} reached: still valid? keep / change (rewrite) / expire. Approve keeps it.`];
  const sug = item.suggestion;
  const lines = [head, `      stale: ${missingLabel(item.missing)}`];
  if (sug && sug.action === 'repoint') lines.push(`      repoint (Approve): ${sug.map.map((m) => `${m.from} → ${m.to}`).join(', ')} → "${sug.rule.text}"`);
  else if (sug && sug.action === 'rewrite') lines.push(`      rewrite (Approve, drafted by a model): "${sug.rule.text}"${sug.rule.scope.paths.length ? ` in ${sug.rule.scope.paths.join(', ')}` : ''}`);
  else lines.push(`      no suggestion${item.drafting ? ' yet (a rewrite is being drafted)' : ''}: choose repoint <from=to>, rewrite or expire`);
  return lines;
}

/**
 * Applies a choice to a stale (s…) or revisit (d…) item in the ledger: repoint / rewrite (a replacing rule,
 * `replaces`), expire (status expired), keep (a revisit: the reminder is done). Returns the lines to print.
 * Throws when the choice can't be applied; nothing is changed then.
 */
function applyChoice(ledger, item, action, { git, repo, input = null, map = null, now = new Date() }) {
  const rule = ledger.rules.find((r) => r.id === item.ruleId);
  if (!rule || rule.status !== 'active') throw new Error(`Rule ${item.ruleId} is no longer active`);
  const today = now.toISOString().slice(0, 10);
  const kindWord = item.id.startsWith('s') ? 'stale' : 'revisit';
  if (action === 'expire') {
    const why = kindWord === 'stale' ? `stale: ${missingLabel(item.missing)}` : `revisited on ${today}: no longer valid`;
    expireRule(ledger, rule.id, { reason: `${why}; expired by the user through the batch`, now });
    return [`⏹  Expired [${rule.id}]: ${rule.text}. It no longer applies, in this session too.`];
  }
  if (action === 'keep') {
    if (kindWord !== 'revisit') throw new Error(`${item.id} is a stale rule: choose repoint, rewrite or expire`);
    keepRevisited(ledger, rule.id, { now });
    return [`✅ Kept [${rule.id}]: ${rule.text} (revisited; no more reminder).`];
  }
  let draft;
  if (action === 'repoint') {
    if (map && map.length) draft = repointRule(rule, map);
    else if (item.suggestion && item.suggestion.action === 'repoint') draft = item.suggestion.rule;
    else throw new Error(`No repoint suggested for ${item.id}: give it as from=to, e.g. nsit pending repoint ${item.id} src/old.js=src/new.js`);
  } else if (action === 'rewrite') {
    if (input) draft = { why: rule.why, scope: rule.scope, strength: rule.strength, expiry: kindWord === 'revisit' ? null : rule.expiry, check: rule.check, ...input };
    else if (item.suggestion) draft = item.suggestion.rule;
    else throw new Error(`No rewrite drafted for ${item.id}: pass the new rule as JSON (--json or stdin)`);
  } else throw new Error(`Unknown choice ${action}`);
  const added = addRule(ledger, { ...draft, replaces: [rule.id], role: 'user', via: kindWord }, { git: { ...git, session: sessionFromEnv() } });
  added.anchors = recordAnchors(repo, added);
  cacheAnchors(dataDir({ root: repo.root }), repo.root, added, added.anchors);
  return [`🔁 Replaced [${rule.id}] with [${added.id}] for ${scopeLabel(added)}: ${added.text}`];
}

/** A b item (another branch adds an overlapping rule) or a c item (two rules met in a merge), for the list. */
function branchItemLines(item) {
  if (item.id.startsWith('b')) {
    const what = { same: 'is the same rule as', narrower: 'overlaps (one is narrower)', contradiction: 'CONTRADICTS' }[item.kind] || 'overlaps';
    return [
      `  [${item.id}] yours [${item.mine.id}] "${item.mine.text}" ${what} [${item.theirs.id}] "${item.theirs.text}" on ${item.branch}${item.reason ? ` (${item.reason})` : ''}`,
      `      theirs (Approve: copy their entry, no merge conflict) | merge${item.merged ? ` ("${item.merged}")` : ' --text "…"'} | both | drop${item.kind === 'contradiction' ? ' · blocks the push until chosen' : ''}`,
    ];
  }
  return [
    `  [${item.id}] [${item.a.id}] "${item.a.text}" ${item.kind === 'contradiction' ? 'contradicts' : 'repeats'} [${item.b.id}] "${item.b.text}"${item.reason ? ` (${item.reason})` : ''}`,
    `      keep ${item.id} ${item.a.id} | keep ${item.id} ${item.b.id} | merge${item.merged ? ` ("${item.merged}")` : ' --text "…"'} | both`,
  ];
}

const ITEM_CHOICES = ['repoint', 'rewrite', 'expire', 'keep', 'theirs', 'merge', 'both', 'drop'];

function cmdPending(root, positional, flags) {
  const [sub = 'list', ...args] = positional;
  const dir = dataDir({ root });
  const pending = dir ? loadPending(dir, root) : { drafts: [], violations: [], stale: [], revisits: [], branches: [], merged: [] };
  const items = [...pending.stale, ...pending.revisits, ...pending.branches, ...pending.merged];
  const ids = ITEM_CHOICES.includes(sub) ? args.slice(0, 1) : args;
  const known = new Set([...pending.drafts.map((d) => d.pid), ...pending.violations.map((v) => v.vid), ...items.map((i) => i.id)]);
  const unknown = ids.filter((p) => !known.has(p));
  if (unknown.length) throw new Error(`Nothing pending with id ${unknown.join(', ')}. See nsit pending list.`);
  const pids = ids.filter((id) => id.startsWith('p'));
  const vids = ids.filter((id) => id.startsWith('v'));
  const iids = ids.filter((id) => /^[sdbc]/.test(id));
  // No ids: everything. Ids of one kind only: just those.
  const chosen = ids.length ? pending.drafts.filter((d) => pids.includes(d.pid)) : pending.drafts;
  const chosenV = ids.length ? pending.violations.filter((v) => vids.includes(v.vid)) : pending.violations;
  const chosenI = ids.length ? items.filter((i) => iids.includes(i.id)) : items;
  const nothing = !pending.drafts.length && !pending.violations.length && !items.length;

  if (sub === 'list') {
    if (flags.json) {
      const { drafts, violations, stale, revisits, branches, merged } = pending;
      console.log(JSON.stringify({ drafts, violations, stale, revisits, branches, merged }, null, 2));
      return;
    }
    if (nothing) {
      console.log('Nothing is waiting for approval.');
      return;
    }
    const ledger = loadLedger(root);
    if (pending.drafts.length) console.log(`${pending.drafts.length} rule(s) captured from the conversation, not saved yet:`);
    for (const d of pending.drafts) {
      console.log(`  [${d.pid}] ${d.text}${d.strength === 'block' ? ' · hard rule' : ''}`);
      if (d.why) console.log(`      why: ${d.why}`);
      console.log(`      applies to: ${scopeLabel(d)}${d.expiry ? ` · ${expiryLabel(d.expiry)}` : ''}`);
      if (d.check) console.log(`      ${checkLabel(d.check)}`);
      for (const id of d.replaces || []) {
        const old = ledger.rules.find((r) => r.id === id);
        if (old) console.log(`      replaces [${id}]: ${old.text}`);
      }
      if (d.quote) console.log(`      from: "${d.quote}"`);
      if (d.lesson) console.log(`      lesson (${d.lesson}) from: ${d.note || d.role}`);
    }
    if (pending.violations.length) {
      console.log(`${pending.violations.length} rule violation(s) recorded on this machine, not in the ledger yet:`);
      for (const v of pending.violations) {
        const r = ledger.rules.find((x) => x.id === v.ruleId);
        console.log(`  [${v.vid}] ${v.date} ${v.checkpoint} ${v.where}: [${v.ruleId}] ${r ? r.text : '(rule gone)'}`);
      }
    }
    if (pending.stale.length) {
      console.log(`${pending.stale.length} stale rule(s): they name code that moved or went away. Repoint / rewrite / expire?`);
      for (const i of pending.stale) for (const l of itemLines(i, ledger)) console.log(l);
    }
    if (pending.revisits.length) {
      console.log(`${pending.revisits.length} rule(s) to revisit. Still valid? Keep / change / expire.`);
      for (const i of pending.revisits) for (const l of itemLines(i, ledger)) console.log(l);
    }
    if (pending.branches.length) {
      console.log(`${pending.branches.length} rule(s) this branch adds that another pending branch adds too, or contradicts:`);
      for (const i of pending.branches) for (const l of branchItemLines(i)) console.log(l);
    }
    if (pending.merged.length) {
      console.log(`${pending.merged.length} pair(s) of rules that met in a merge:`);
      for (const i of pending.merged) for (const l of branchItemLines(i)) console.log(l);
    }
    return;
  }

  if (sub === 'discard') {
    const removed = dir ? removePending(dir, root, ids.length ? pids : []) : [];
    const keptLocal = dir && (!ids.length || vids.length) ? keepViolationsLocal(dir, root, vids) : [];
    const dismissed = dir && (!ids.length || iids.length) ? dismissItems(dir, root, iids) : [];
    if (!removed.length && !keptLocal.length && !dismissed.length) console.log('Nothing was waiting.');
    if (removed.length) console.log(`Discarded ${removed.length} captured rule(s); nothing was written. Stop following them in this session.`);
    if (keptLocal.length) {
      console.log(`${keptLocal.length} violation(s) stay on this machine only, not in the ledger. They still count: a broken rule is still checked at edit time.`);
    }
    if (dismissed.length) console.log(`Left ${dismissed.length} item(s) as they are; not offered again for 14 days (a contradiction with another branch still blocks the push).`);
    return;
  }

  if (ITEM_CHOICES.includes(sub)) {
    const item = chosenI[0];
    if (!item || ids.length !== 1) throw new Error(`Usage: nsit pending ${sub} <id>${sub === 'repoint' ? ' [from=to ...]' : ''}  (nsit pending help)`);
    const ledger = loadLedger(root);
    let lines;
    if (item.id.startsWith('b')) {
      if (!['theirs', 'merge', 'both', 'drop'].includes(sub)) throw new Error(`${item.id}: choose theirs, merge, both or drop`);
      lines = applyBranchChoice(ledger, item, sub, { text: typeof flags.text === 'string' ? flags.text : null });
      recordDecision(dir, root, { key: item.key, choice: sub, mine: item.mine.id, theirs: item.theirs.id, branch: item.branch, theirsSig: ruleSig(JSON.parse(item.theirsLine)) });
    } else if (item.id.startsWith('c')) {
      if (!['keep', 'merge', 'both'].includes(sub)) throw new Error(`${item.id}: choose keep <rule id>, merge or both`);
      const r = applyMergedChoice(ledger, item, sub, { keep: args[1] || null, text: typeof flags.text === 'string' ? flags.text : null, git: { ...gitInfo(root), session: sessionFromEnv() } });
      if (r.rule) cacheAnchors(dir, root, r.rule, recordAnchors(openRepo(root), r.rule));
      if (sub === 'both') recordDecision(dir, root, { key: item.key, choice: 'both', mine: item.a.id, theirs: item.b.id, branch: '' });
      lines = r.lines;
    } else {
      if (!['repoint', 'rewrite', 'expire', 'keep'].includes(sub)) throw new Error(`${item.id}: choose repoint, rewrite, expire or keep`);
      const map = sub === 'repoint'
        ? args.slice(1).map((a) => a.split('=')).filter((p) => p.length === 2 && p[0] && p[1]).map(([from, to]) => ({ from: from.replace(/\/+$/, ''), to: to.replace(/\/+$/, '') }))
        : null;
      let input = null;
      if (sub === 'rewrite') {
        const raw = typeof flags.json === 'string' ? flags.json : process.stdin.isTTY ? '' : readStdin();
        if (raw.trim()) {
          try {
            input = JSON.parse(raw);
          } catch {
            throw new Error('nsit pending rewrite takes the new rule as JSON, on stdin or with --json');
          }
        }
      }
      lines = applyChoice(ledger, item, sub, { git: gitInfo(root), repo: openRepo(root), input, map });
    }
    const summary = persist(root, ledger);
    removeItems(dir, root, { ids: [item.id] });
    for (const l of lines) console.log(l);
    console.log(`   ${budgetLine(summary)}`);
    console.log(`   ${STALE_NOTE}`);
    return;
  }

  if (sub === 'approve') {
    if (!chosen.length && !chosenV.length && !chosenI.length) {
      console.log('Nothing is waiting for approval.');
      return;
    }
    const ledger = loadLedger(root);
    const git = gitInfo(root);
    const repo = openRepo(root);
    const saved = [];
    const failed = [];
    for (const d of chosen) {
      try {
        // A rule an earlier draft in this batch already replaced isn't replaced twice.
        const replaces = (d.replaces || []).filter((id) => ledger.rules.find((r) => r.id === id && r.status === 'active'));
        // Lessons (D18) keep their role (failed-command, bug-fix) and, for a bug, the fix commit and branch as origin.
        const lesson = d.lesson ? { role: d.role || 'failed-command', via: 'lesson' } : { role: 'user', via: 'capture' };
        const origin = d.ref && d.ref.commit ? { branch: d.ref.branch || null, commit: d.ref.commit, ticket: d.ref.ticket || git.ticket || null } : git;
        // The session the rule was captured in (the draft's), else the one approving it.
        const rule = addRule(ledger, { ...d, replaces, ...lesson }, { git: { ...origin, session: sessionFromEnv() } });
        rule.anchors = recordAnchors(repo, rule);
        saved.push({ draft: d, rule, replaced: replaces.map((id) => ledger.rules.find((r) => r.id === id)) });
      } catch (err) {
        failed.push({ draft: d, reason: err.message });
      }
    }
    // Violations: one `violated` event each (P6), written into the project only now (D9, D6).
    const written = new Map();
    for (const v of chosenV) {
      if (!recordViolation(ledger, v)) continue;
      written.set(v.ruleId, (written.get(v.ruleId) || 0) + 1);
    }
    // Stale and revisit items: each one's suggestion (repoint / drafted rewrite / keep). No suggestion: it waits.
    // Another branch's rule (b): use theirs, the default. Rules that met in a merge (c): they need a choice.
    const applied = [];
    const waiting = [];
    for (const item of chosenI) {
      if (item.id.startsWith('c')) {
        waiting.push(item);
        continue;
      }
      const action = item.id.startsWith('b') ? 'theirs' : item.id.startsWith('d') ? 'keep' : item.suggestion ? item.suggestion.action : null;
      if (!action) {
        waiting.push(item);
        continue;
      }
      try {
        if (item.id.startsWith('b')) {
          applied.push({ item, lines: applyBranchChoice(ledger, item, 'theirs') });
          recordDecision(dir, root, { key: item.key, choice: 'theirs', mine: item.mine.id, theirs: item.theirs.id, branch: item.branch });
        } else applied.push({ item, lines: applyChoice(ledger, item, action, { git, repo }) });
      } catch (err) {
        failed.push({ draft: { pid: item.id }, reason: err.message });
      }
    }
    let summary = null;
    if (saved.length || chosenV.length || applied.length) {
      summary = persist(root, ledger);
      for (const { rule } of saved) cacheAnchors(dir, root, rule, rule.anchors);
      if (saved.length) removePending(dir, root, saved.map((s) => s.draft.pid));
      if (chosenV.length) removeViolations(dir, root, chosenV.map((v) => v.vid));
      if (applied.length) removeItems(dir, root, { ids: applied.map((a) => a.item.id) });
    }
    for (const { rule, replaced } of saved) {
      console.log(`📌 Remembered [${rule.id}] for ${scopeLabel(rule)}: ${rule.text}`);
      for (const r of replaced) console.log(`   Replaced [${r.id}]: ${r.text}. It no longer applies, in this session too.`);
    }
    for (const { lines } of applied) for (const l of lines) console.log(l);
    for (const { draft, reason } of failed) console.log(`   Not saved [${draft.pid}]: ${reason} (still pending)`);
    for (const item of waiting) {
      if (item.id.startsWith('c')) console.log(`   Not changed [${item.id}]: choose nsit pending keep ${item.id} ${item.a.id} | keep ${item.id} ${item.b.id} | merge ${item.id} | both ${item.id}`);
      else console.log(`   Not changed [${item.id}]: no suggestion for [${item.ruleId}]. Choose: nsit pending repoint ${item.id} <from=to> | rewrite ${item.id} (new rule JSON) | expire ${item.id}`);
    }
    if (written.size) {
      const parts = [...written.entries()].map(([id, n]) => `[${id}] +${n}`);
      console.log(`📈 Wrote ${chosenV.length} violation(s) into the project's rule history (events/): ${parts.join(', ')}.`);
    }
    if (saved.length || applied.length) {
      console.log(`   ${budgetLine(summary)}`);
      console.log(`   ${STALE_NOTE}`);
    }
    if (failed.length && !saved.length && !chosenV.length && !applied.length) process.exitCode = 1;
    return;
  }
  if (['help', '--help', '-h'].includes(sub) || flags.help) {
    console.log(USAGE.split('\n').filter((l) => /^Usage|nsit pending|^ {40,}/.test(l)).join('\n'));
    return;
  }
  throw new Error('Usage: nsit pending <list|approve|discard|repoint|rewrite|expire|keep|theirs|merge|both|drop> [ids]  (nsit pending help)');
}

/** What session start checks, run now: expired rules, revisit dates, stale rules. */
function cmdSweep(root) {
  const dir = dataDir({ root });
  const found = sweep(root, { dir, draft: false });
  if (found.converted) console.log('Converted the ledger to format 2 (one rule per line; counts in events/). Commit the change.');
  for (const { rule, reason } of found.expired) console.log(`⏹  Expired [${rule.id}] (${reason}): ${rule.text}`);
  if (found.backfilled) console.log(`Worked out what ${found.backfilled} rule(s) point at in the code (anchors, kept on this machine).`);
  const pending = dir ? loadPending(dir, root) : { stale: found.stale, revisits: found.revisits };
  const n = pending.stale.length + pending.revisits.length;
  if (n) console.log(`${pending.stale.length} stale rule(s) and ${pending.revisits.length} to revisit wait in the batch: nsit pending list.`);
  if (!found.expired.length && !n) console.log('No rule expired, went stale or is due for a revisit.');
  if (found.expired.length) console.log(STALE_NOTE);
}

function cmdCheck(root, flags) {
  const ledger = loadLedger(root);
  const rules = patternRules(ledger);
  if (!rules.length) {
    console.log('No rule has a check a script can run. Prose rules are reviewed at push / PR time.');
    return;
  }
  const added = (flags.staged ? stagedAdded(root) : workingAdded(root)).filter((a) => !isOwnFile(a.file));
  const v = patternViolations(rules, added);
  if (!v.length) {
    console.log(`No ${flags.staged ? 'staged' : 'uncommitted'} change breaks a checked rule (${rules.length} checked).`);
    return;
  }
  console.log(violationReport(v, flags.staged ? 'commit' : 'test').replace(/^never-say-it-twice blocked [^:]*:/, 'These changes would be blocked:'));
  process.exitCode = 3;
}

/** The visual page (D14): written outside the project, opened in the browser when asked. */
async function cmdRulesPage(root, flags) {
  const ledger = loadLedger(root);
  const dir = dataDir({ root });
  const pending = dir ? loadPending(dir, root) : {};
  const html = buildPage(ledger, { local: localViolationCounts(dir, root), pending, project: path.basename(root) });
  const file = writePage(root, html, dir);
  const n = activeRules(ledger).length;
  if (flags.open && (await openFile(file))) {
    console.log(`Opened the rules page in your browser (${n} rule(s) in force): ${file}`);
  } else {
    console.log(`${flags.open ? 'Could not open a browser. ' : ''}Rules page (${n} rule(s) in force): ${file}`);
  }
  console.log('It is a local file: no network calls, nothing written into the project.');
}

/** Checks that work without Claude (D2 extension): preview by default, write only with --apply. */
function cmdExportChecks(root, flags) {
  if (flags.remove) {
    const r = removeHook(root);
    if (r.action === 'none') console.log('No never-say-it-twice part in the pre-commit hook; nothing changed.');
    else console.log(r.action === 'deleted' ? `Removed the pre-commit hook ${r.file} (it only ran our check).` : `Took our part out of ${r.file}; the rest of your hook is unchanged.`);
    console.log(`${CHECK_SCRIPT_REL} is left in place; delete it if you no longer want it.`);
    return;
  }
  const plan = exportPlan(root, { ci: Boolean(flags.ci), mergeDriver: Boolean(flags['merge-driver']) });
  if (flags.apply) {
    applyPlan(root, plan);
    for (const l of describePlan(plan, root, { applied: true })) console.log(l);
    const driver = plan.driver ? [plan.driver.script, { rel: '.gitattributes', action: plan.driver.attributes.action === 'unchanged' ? 'unchanged' : 'update' }] : [];
    const toCommit = [plan.script, plan.ci, ...driver].filter((f) => f && ['create', 'update'].includes(f.action)).map((f) => f.rel);
    if (toCommit.length) {
      console.log(`\nCommit ${toCommit.join(' and ')} so teammates get ${toCommit.length > 1 ? 'them' : 'it'}.`);
      console.log(`Git doesn't share hooks: a teammate without the plugin adds \`node ${CHECK_SCRIPT_REL} || exit 1\` to their pre-commit hook${plan.ci ? '' : ', or you add a pull-request check with --ci'}.`);
      if (plan.driver) console.log(`Git doesn't share its config either: each clone runs \`nsit export-checks --merge-driver --apply\` once, or \`git config merge.never-say-it-twice.driver "${plan.driver.config.command}"\`. Without it the ledger merges as plain text, which usually works too.`);
    }
    if (plan.hook.action === 'refuse' || plan.script.action === 'refuse') process.exitCode = 1;
    return;
  }
  for (const l of describePlan(plan, root)) console.log(l);
}

/** A merge / pull / rebase stopped on the rule files (P11b): merge them rule by rule and stage them. */
function cmdResolve(root, flags) {
  const take = {};
  for (const side of ['ours', 'theirs']) for (const id of Array.isArray(flags[side]) ? flags[side] : []) take[id] = side;
  const r = resolveMerge(root, { take });
  console.log(resolveReport(r));
  if (r.active && r.ledger === 'conflict') process.exitCode = 1;
}

/** The PR description section (P5). Nothing printed but a note when the branch changes no rule. */
function cmdPrSummary(root) {
  const text = prSummary(root, { dir: dataDir({ root }) });
  console.log(text || 'This branch adds, changes or retires no project rule.');
}

/** Other pending branches' rules next to this branch's, by script (no model, local refs; --fetch fetches first). */
function cmdBranches(root, flags) {
  const dir = dataDir({ root });
  const r = checkBranches(root, { dir, fetch: Boolean(flags.fetch), useModel: Boolean(flags.model) });
  if (!r.scan) {
    console.log('No default branch found (origin/HEAD, main or master): nothing to compare with.');
    return;
  }
  const mine = r.scan.mine.changes;
  console.log(`This branch adds ${mine.added.length}, changes ${mine.changed.length} and retires ${mine.retired.length} rule(s) since it left ${r.scan.defaultName}.`);
  console.log(`Other pending work with rule changes: ${r.scan.sources.map((s) => s.name).join(', ') || 'none'}.`);
  const items = [...r.contradictions, ...r.duplicates];
  if (!items.length) console.log(r.pairs.length ? `${r.pairs.length} similar pair(s), none judged the same or contradicting${flags.model ? '' : ' by script (--model asks a model)'}.` : 'No overlapping rule.');
  for (const i of items) for (const l of branchItemLines(i)) console.log(l);
}

function cmdRender(root) {
  const summary = renderAll(root, loadLedger(root));
  console.log(budgetLine(summary));
}

function fail(err) {
  console.error(err.message);
  process.exitCode = err instanceof SensitiveContentError ? 2 : 1;
}

export function main(argv) {
  const [command, ...rest] = argv;
  const { flags, positional } = parseArgs(rest);
  const root = projectRoot();
  try {
    const result = dispatch(command, root, flags, positional);
    if (result && typeof result.then === 'function') return result.catch(fail);
    return result;
  } catch (err) {
    fail(err);
  }
}

function dispatch(command, root, flags, positional) {
  switch (command) {
    case 'add': return cmdAdd(root, flags);
    case 'list': return cmdList(root, flags);
    case 'forget': return cmdForget(root, positional, flags);
    case 'render': return cmdRender(root);
    case 'pending': return cmdPending(root, positional, flags);
    case 'check': return cmdCheck(root, flags);
    case 'sweep': return cmdSweep(root);
    case 'rules-page': return cmdRulesPage(root, flags);
    case 'export-checks': return cmdExportChecks(root, flags);
    case 'resolve': return cmdResolve(root, flags);
    case 'pr-summary': return cmdPrSummary(root);
    case 'branches': return cmdBranches(root, flags);
    case 'where':
      console.log(`project: ${root}\nledger:  ${ledgerPath(root)}`);
      return;
    default:
      console.log(USAGE);
      process.exitCode = !command || ['help', '--help', '-h'].includes(command) ? 0 : 1;
  }
}

main(process.argv.slice(2));
