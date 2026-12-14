// nsit: the plugin's command line. Skills call it; people can too.
//   nsit add [--dry-run] [--json '<rule json>']   add a rule (JSON on stdin if --json is left out)
//   nsit list [--json] [--all]                    the current rules, grouped by where they apply
//   nsit forget <id> [--reason "..."]             retire a rule (kept in the ledger as history)
//   nsit render                                   regenerate CLAUDE.md's block and the scoped rule files
//   nsit where                                    print the project folder and ledger path
//   nsit pending list [--json]                    the batch: captured rules (p1…) and recorded violations (v1…)
//   nsit pending approve [p1 v1 ...]              save rules, write violations into the ledger (all when no ids)
//   nsit pending discard [p1 v1 ...]              drop rules; keep violations on this machine only (all when no ids)
//   nsit check [--staged]                         run the scripted checks on the uncommitted (or staged) changes
// Exit codes: 0 ok, 1 error, 2 refused because it held a secret or personal data, 3 `check` found a violation.
import fs from 'node:fs';
import { projectRoot, gitInfo } from './git.mjs';
import { loadLedger, saveLedger, addRule, forgetRule, activeRules, ledgerPath, originLabel, LEDGER_REL } from './ledger.mjs';
import { renderAll, ruleLine, claudeBlock, estimateTokens, PROJECT_RULES_SOFT_CAP } from './render.mjs';
import { SensitiveContentError } from './redact.mjs';
import { dataDir, loadPending, removePending, removeViolations, keepViolationsLocal, localViolationCounts } from './pending.mjs';
import { patternRules, patternViolations, violationReport, isOwnFile } from './checks.mjs';
import { stagedAdded, workingAdded } from './checkpoint.mjs';

const STALE_NOTE =
  'CLAUDE.md and .claude/rules/never-say-it-twice/ are regenerated and up to date; ' +
  'any copy loaded earlier in this session is out of date. Nothing to edit by hand.';

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && ['json', 'reason'].includes(key)) {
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

function cmdAdd(root, flags) {
  const raw = typeof flags.json === 'string' ? flags.json : readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error('nsit add needs the rule as JSON, on stdin or with --json');
  }
  const ledger = loadLedger(root);
  const rule = addRule(ledger, input, { git: gitInfo(root) });
  const replaced = (input.replaces || []).map((id) => ledger.rules.find((r) => r.id === id));
  if (flags['dry-run']) {
    console.log(`Would remember: ${ruleLine(rule).replace(/ \[r[0-9a-f]+\]$/, '')}`);
    console.log(`  applies to: ${scopeLabel(rule)}${rule.expiry ? ` · ${expiryLabel(rule.expiry)}` : ''}`);
    console.log(`  ${checkLabel(rule.check) || 'prose rule: reviewed by a model at push / PR'}`);
    for (const r of replaced) console.log(`  replaces: ${ruleLine(r)}`);
    return;
  }
  saveLedger(root, ledger);
  const summary = renderAll(root, ledger);
  console.log(`📌 Remembered [${rule.id}] for ${scopeLabel(rule)}: ${rule.text}`);
  for (const r of replaced) console.log(`   Replaced [${r.id}]: ${r.text}. It no longer applies, in this session too.`);
  console.log(`   ${budgetLine(summary)}`);
  console.log(`   ${STALE_NOTE}`);
}

function cmdList(root, flags) {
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
  saveLedger(root, ledger);
  const summary = renderAll(root, ledger);
  console.log(`🗑  Forgot [${rule.id}]: ${rule.text}. It no longer applies, in this session too.`);
  console.log(`   ${budgetLine(summary)}`);
  console.log(`   ${STALE_NOTE}`);
}

function cmdPending(root, positional, flags) {
  const [sub = 'list', ...ids] = positional;
  const dir = dataDir({ root });
  const pending = dir ? loadPending(dir, root) : { drafts: [], violations: [] };
  const known = new Set([...pending.drafts.map((d) => d.pid), ...pending.violations.map((v) => v.vid)]);
  const unknown = ids.filter((p) => !known.has(p));
  if (unknown.length) throw new Error(`Nothing pending with id ${unknown.join(', ')}. See nsit pending list.`);
  const pids = ids.filter((id) => id.startsWith('p'));
  const vids = ids.filter((id) => id.startsWith('v'));
  // No ids: everything. Ids of one kind only: just those.
  const chosen = ids.length ? pending.drafts.filter((d) => pids.includes(d.pid)) : pending.drafts;
  const chosenV = ids.length ? pending.violations.filter((v) => vids.includes(v.vid)) : pending.violations;
  const nothing = !pending.drafts.length && !pending.violations.length;

  if (sub === 'list') {
    if (flags.json) {
      console.log(JSON.stringify({ drafts: pending.drafts, violations: pending.violations }, null, 2));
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
    }
    if (pending.violations.length) {
      console.log(`${pending.violations.length} rule violation(s) recorded on this machine, not in the ledger yet:`);
      for (const v of pending.violations) {
        const r = ledger.rules.find((x) => x.id === v.ruleId);
        console.log(`  [${v.vid}] ${v.date} ${v.checkpoint} ${v.where}: [${v.ruleId}] ${r ? r.text : '(rule gone)'}`);
      }
    }
    return;
  }

  if (sub === 'discard') {
    const removed = dir ? removePending(dir, root, ids.length ? pids : []) : [];
    const keptLocal = dir && (!ids.length || vids.length) ? keepViolationsLocal(dir, root, vids) : [];
    if (!removed.length && !keptLocal.length) console.log('Nothing was waiting.');
    if (removed.length) console.log(`Discarded ${removed.length} captured rule(s); nothing was written. Stop following them in this session.`);
    if (keptLocal.length) {
      console.log(`${keptLocal.length} violation(s) stay on this machine only, not in the ledger. They still count: a broken rule is still checked at edit time.`);
    }
    return;
  }

  if (sub === 'approve') {
    if (!chosen.length && !chosenV.length) {
      console.log('Nothing is waiting for approval.');
      return;
    }
    const ledger = loadLedger(root);
    const git = gitInfo(root);
    const saved = [];
    const failed = [];
    for (const d of chosen) {
      try {
        // A rule an earlier draft in this batch already replaced isn't replaced twice.
        const replaces = (d.replaces || []).filter((id) => ledger.rules.find((r) => r.id === id && r.status === 'active'));
        const rule = addRule(ledger, { ...d, replaces, role: 'user', via: 'capture' }, { git });
        saved.push({ draft: d, rule, replaced: replaces.map((id) => ledger.rules.find((r) => r.id === id)) });
      } catch (err) {
        failed.push({ draft: d, reason: err.message });
      }
    }
    // Violations: the rule's count and a history entry, written into the committed ledger only now (D9, D6).
    const written = new Map();
    for (const v of chosenV) {
      const rule = ledger.rules.find((r) => r.id === v.ruleId);
      if (!rule) continue;
      rule.violations = (rule.violations || 0) + 1;
      rule.history.push({ date: v.date, event: 'violated', checkpoint: v.checkpoint, where: v.where });
      written.set(rule.id, (written.get(rule.id) || 0) + 1);
    }
    let summary = null;
    if (saved.length || chosenV.length) {
      saveLedger(root, ledger);
      summary = renderAll(root, ledger);
      if (saved.length) removePending(dir, root, saved.map((s) => s.draft.pid));
      if (chosenV.length) removeViolations(dir, root, chosenV.map((v) => v.vid));
    }
    for (const { rule, replaced } of saved) {
      console.log(`📌 Remembered [${rule.id}] for ${scopeLabel(rule)}: ${rule.text}`);
      for (const r of replaced) console.log(`   Replaced [${r.id}]: ${r.text}. It no longer applies, in this session too.`);
    }
    for (const { draft, reason } of failed) console.log(`   Not saved [${draft.pid}]: ${reason} (still pending)`);
    if (written.size) {
      const parts = [...written.entries()].map(([id, n]) => `[${id}] +${n}`);
      console.log(`📈 Wrote ${chosenV.length} violation(s) into the ledger history: ${parts.join(', ')}.`);
    }
    if (saved.length) {
      console.log(`   ${budgetLine(summary)}`);
      console.log(`   ${STALE_NOTE}`);
    }
    if (failed.length && !saved.length && !chosenV.length) process.exitCode = 1;
    return;
  }
  throw new Error('Usage: nsit pending <list|approve|discard> [ids]');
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

function cmdRender(root) {
  const summary = renderAll(root, loadLedger(root));
  console.log(budgetLine(summary));
}

export function main(argv) {
  const [command, ...rest] = argv;
  const { flags, positional } = parseArgs(rest);
  const root = projectRoot();
  try {
    switch (command) {
      case 'add': return cmdAdd(root, flags);
      case 'list': return cmdList(root, flags);
      case 'forget': return cmdForget(root, positional, flags);
      case 'render': return cmdRender(root);
      case 'pending': return cmdPending(root, positional, flags);
      case 'check': return cmdCheck(root, flags);
      case 'where':
        console.log(`project: ${root}\nledger:  ${ledgerPath(root)}`);
        return;
      default:
        console.log('Usage: nsit <add|list|forget|render|where|pending|check>  (see the top of lib/cli.mjs)');
        process.exitCode = command ? 1 : 0;
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = err instanceof SensitiveContentError ? 2 : 1;
  }
}

main(process.argv.slice(2));
