// never-say-it-twice: a git merge driver for the rules ledger, so two branches that each change different rules
// merge without a conflict even when their lines touch. Installed only on request (`/export-checks
// --merge-driver`): .gitattributes names it, and each clone's own git config points at this file:
//   git config merge.never-say-it-twice.name "never-say-it-twice ledger"
//   git config merge.never-say-it-twice.driver "node .claude/never-say-it-twice/merge-ledger.mjs %O %A %B"
// Git runs it with the base (%O), ours (%A, where the result goes) and theirs (%B). Rule by rule: a rule changed on
// one side takes that side; added rules are kept; the same rule changed differently on both sides is left for
// `nsit resolve` (exit 1, git marks the file conflicted). Anything it doesn't understand (a format 1 or newer
// ledger, broken JSON) also exits 1, so git falls back to a normal conflict. Node only, no dependencies, no network.
// A verbatim copy of the plugin's export/merge-ledger.mjs; a unit test keeps it in step with lib/resolve.mjs.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LEDGER_VERSION = 2;

/** id -> the rule's line, or null when the text isn't a format 2 ledger. Empty text is an empty ledger. */
export function linesOf(text) {
  if (!String(text || '').trim()) return new Map();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || !Array.isArray(data.rules) || Number(data.version) !== LEDGER_VERSION) return null;
  return new Map(data.rules.filter((r) => r && typeof r.id === 'string').map((r) => [r.id, JSON.stringify(r)]));
}

/** Three-way merge of id -> line maps: { lines: Map, conflicts: [ids] }. */
export function mergeLines(base, ours, theirs) {
  const lines = new Map();
  const conflicts = [];
  for (const id of [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].sort()) {
    const [b, o, t] = [base.get(id) ?? null, ours.get(id) ?? null, theirs.get(id) ?? null];
    const pick = o === t ? o : o === b ? t : t === b ? o : undefined;
    if (pick === undefined) {
      conflicts.push(id);
      if (o != null) lines.set(id, o); // ours stays in the file; `nsit resolve` reads git's stages
    } else if (pick != null) lines.set(id, pick);
  }
  return { lines, conflicts };
}

/** The ledger text: the same layout as the plugin writes (sorted by id, one rule per line, commas on their own lines). */
export function formatLines(lines) {
  const ids = [...lines.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out = ['{', `  "version": ${LEDGER_VERSION},`];
  if (!ids.length) out.push('  "rules": []');
  else {
    out.push('  "rules": [');
    ids.forEach((id, i) => {
      if (i) out.push('    ,');
      out.push(`    ${lines.get(id)}`);
    });
    out.push('  ]');
  }
  out.push('}');
  return out.join('\n') + '\n';
}

/** Runs the driver on three files. Returns the exit code: 0 merged, 1 conflict or not understood. */
export function run([basePath, oursPath, theirsPath] = []) {
  let texts;
  try {
    texts = [basePath, oursPath, theirsPath].map((p) => fs.readFileSync(p, 'utf8'));
  } catch {
    return 1;
  }
  const [b, o, t] = texts.map(linesOf);
  if (!b || !o || !t) return 1;
  const { lines, conflicts } = mergeLines(b, o, t);
  fs.writeFileSync(oursPath, formatLines(lines));
  return conflicts.length ? 1 : 0;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) process.exitCode = run(process.argv.slice(2));
