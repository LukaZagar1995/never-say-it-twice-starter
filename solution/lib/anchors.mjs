// Anchors (design D17): what a rule points at in the code, recorded when the rule is saved, so a script can
// tell later that the rule has gone stale.
//   glob    a scope glob; still matches some file?
//   path    a file or folder named in the text (backticked or path-like); still there?
//   ident   a code identifier named in backticks; still in the files the rule covers (`git grep`)?
//   script  `npm run x`, `pnpm x`, `yarn x`, `bun x`; still a package.json script?
//   make    `make x`; still a Makefile target?
// Only what exists when the rule is saved becomes an anchor, so things a rule bans or plans for are not
// anchors. Identifiers in a "never / don't / instead of" clause are left out as well: a banned name
// disappearing from the code is the rule working, not the rule going stale.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inScope, isOwnFile } from './checks.mjs';
import { projectKey } from './pending.mjs';

const GLOB_CHARS = /[*?[{]/;
const MAX_ANCHORS = 12;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const RUNNER = /^(npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([A-Za-z0-9:_.-]+)/;
const NPM_DIRECT = new Set(['test', 'start', 'stop', 'restart']);
const PM_BUILTINS = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'un', 'exec', 'dlx', 'x', 'update', 'up', 'upgrade',
  'init', 'create', 'publish', 'link', 'unlink', 'why', 'outdated', 'audit', 'config', 'list', 'ls', 'help',
  'version', 'info', 'view', 'cache', 'store', 'prune', 'dedupe', 'rebuild', 'patch', 'pack', 'login', 'logout',
  'global', 'workspace', 'workspaces', 'set', 'run', 'import', 'env', 'setup', 'node', 'fetch', 'licenses',
]);
const MAKE = /^make\s+([A-Za-z0-9_.-]+)/;
const IDENT = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(\))?$/;
const FILE_NAME = /^[\w@.-]+\.(?:[cm]?[jt]sx?|json|md|mdx|ya?ml|toml|lock|py|rb|go|rs|swift|kt|java|c|h|cpp|cs|php|css|scss|less|html|vue|svelte|txt|sh|cfg|ini|xml|sql|graphql|gradle|plist|env|example)$/i;
const PATH_LIKE = /(?:^|[\s(,;'"])((?:\.\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.*{},-]+)+\/?)/g;
const NEGATION = /\b(never|don'?t|do not|not|no|avoid|stop|instead of|rather than|ban(?:ned)?|forbid(?:den)?|without|except)\b/i;
const CODE_WORD = /(?<![\w$.\/-])([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*_[a-z0-9_]+)(?![\w$\/-])/g;
const CLAUSE_END = /[;.!?](?:\s|$)|,\s|\bbut\b/g;

const cleanPath = (p) => p.replace(/^\.\//, '').replace(/\/+$/, '').replace(/[),.;:]+$/, '');

/** One command anchor from a command string, or null. */
function commandAnchor(cmd) {
  const s = cmd.trim();
  let m = RUNNER.exec(s);
  if (m) {
    const [, pm, name] = m;
    const viaRun = /\srun(?:-script)?\s/.test(s + ' ');
    if (pm === 'npm' && !viaRun && !NPM_DIRECT.has(name)) return null;
    if (!viaRun && PM_BUILTINS.has(name)) return null;
    return { kind: 'script', value: name.replace(/[.:]+$/, '') };
  }
  m = MAKE.exec(s);
  return m ? { kind: 'make', value: m[1].replace(/\.+$/, '') } : null;
}

/** Index ranges of the text's clauses that say "never / don't / instead of". */
function negativeRanges(text) {
  const ranges = [];
  let start = 0;
  const push = (end) => {
    const clause = text.slice(start, end);
    const neg = NEGATION.exec(clause);
    if (neg) ranges.push([start + neg.index, end]); // from the negation word to the clause's end
  };
  for (const m of text.matchAll(CLAUSE_END)) {
    push(m.index);
    start = m.index + m[0].length;
  }
  push(text.length); // "Use X instead of Y": only what follows "instead of" is negative
  return ranges;
}

/**
 * The anchors a rule's text and scope name, before checking that they exist. Pure.
 * Returns [{ kind, value }] without duplicates.
 */
export function anchorCandidates(rule) {
  const text = String(rule.text || '');
  const out = [];
  const add = (a) => {
    if (a && a.value && !out.some((o) => o.kind === a.kind && o.value === a.value)) out.push(a);
  };
  for (const p of (rule.scope && rule.scope.paths) || []) add({ kind: 'glob', value: p });

  const negative = negativeRanges(text);
  const isNegative = (i) => negative.some(([a, b]) => i >= a && i < b);
  const forbidden = rule.check && rule.check.kind === 'forbid-pattern' ? safeRegExp(rule.check.pattern, rule.check.flags) : null;

  for (const m of text.matchAll(/`([^`\n]{1,120})`/g)) {
    const s = m[1].trim();
    const cmd = commandAnchor(s);
    if (cmd) {
      add(cmd);
      continue;
    }
    if (s.includes('/') || FILE_NAME.test(s)) {
      if (/^[a-z]+:\/\//i.test(s) || /\s/.test(s)) continue;
      const p = cleanPath(s);
      if (p && !p.startsWith('/') && !p.includes('..')) add({ kind: GLOB_CHARS.test(p) ? 'glob' : 'path', value: p });
      continue;
    }
    if (IDENT.test(s) && s.replace(/\(\)$/, '').length >= 3) {
      const id = s.replace(/\(\)$/, '');
      if (isNegative(m.index)) continue;
      if (forbidden && (forbidden.test(id) || forbidden.test(s) || forbidden.test(`${id}(`))) continue;
      add({ kind: 'ident', value: id });
    }
  }
  // Commands and paths not in backticks.
  for (const m of text.matchAll(/\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?[A-Za-z0-9:_.-]+|make\s+[A-Za-z0-9_.-]+)/g)) {
    add(commandAnchor(m[0]));
  }
  const unquoted = text.replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
  for (const m of unquoted.matchAll(PATH_LIKE)) {
    const p = cleanPath(m[1]);
    if (!p || p.startsWith('/') || p.includes('..') || /:\/\//.test(p)) continue;
    add({ kind: GLOB_CHARS.test(p) ? 'glob' : 'path', value: p });
  }
  // Code-shaped words outside backticks: camelCase, PascalCase with an inner capital, snake_case.
  for (const m of unquoted.replace(PATH_LIKE, (x) => ' '.repeat(x.length)).matchAll(CODE_WORD)) {
    const id = m[1];
    if (isNegative(m.index) || (forbidden && forbidden.test(id))) continue;
    add({ kind: 'ident', value: id });
  }
  return out;
}

function safeRegExp(pattern, flags) {
  try {
    return new RegExp(pattern, flags || '');
  } catch {
    return null;
  }
}

// ---- Existence ------------------------------------------------------------------------------------------

/** Makefile targets, or null when there is no Makefile. */
function makeTargets(repo) {
  const text = repo.read('Makefile') ?? repo.read('makefile') ?? repo.read('GNUmakefile');
  if (text == null) return null;
  return new Set([...text.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((m) => m[1]));
}

/**
 * Which identifiers appear where: one `git grep` for all of them. Returns Map ident -> [files], or null when git
 * can't search (then identifiers are neither recorded nor reported missing).
 */
export function identHits(repo, idents) {
  const want = [...new Set(idents)].filter(Boolean);
  const hits = new Map(want.map((i) => [i, []]));
  if (!want.length) return hits;
  if (!repo.isRepo()) return null;
  const args = ['-c', 'core.quotePath=false', 'grep', '--untracked', '-I', '-F', '-w', '-o', '-z', '--no-color'];
  for (const i of want) args.push('-e', i);
  // Not in the plugin's own files or CLAUDE.md: they name the identifiers because the rules do.
  args.push('--', '.', ':(exclude).claude/never-say-it-twice', ':(exclude).claude/rules/never-say-it-twice', ':(exclude)CLAUDE.md', ':(exclude)**/CLAUDE.md');
  const { status, out } = repo.gitStatus(...args);
  if (status == null) return null; // git failed or timed out: unknown, never "missing"
  for (const line of out.split('\n')) {
    const z = line.indexOf('\0');
    if (z === -1) continue;
    const file = line.slice(0, z);
    const id = line.slice(z + 1);
    if (hits.has(id)) hits.get(id).push(file);
  }
  return hits;
}

/**
 * Checks anchors against the project. Returns { present: [anchors], missing: [anchors], unknown: [anchors] }.
 * `hits` from identHits() may be shared between rules; computed here when left out.
 */
export function checkAnchors(repo, rule, anchors, { hits = null } = {}) {
  const res = { present: [], missing: [], unknown: [] };
  const files = repo.files();
  const pkg = repo.packageJson();
  const scripts = pkg.data && pkg.data.scripts && typeof pkg.data.scripts === 'object' ? pkg.data.scripts : null;
  let targets;
  const idents = anchors.filter((a) => a.kind === 'ident').map((a) => a.value);
  const h = idents.length ? hits || identHits(repo, idents) : null;
  for (const a of anchors) {
    let ok = null;
    switch (a.kind) {
      case 'glob':
        ok = files ? files.some((f) => !isOwnFile(f) && inScope([a.value], f)) : null;
        break;
      case 'path':
        ok = repo.exists(a.value);
        break;
      case 'ident': {
        const where = h && h.get(a.value);
        ok = where ? where.some((f) => inScope(rule.scope.paths, f)) : null;
        break;
      }
      case 'script':
        ok = pkg.broken ? null : Boolean(scripts && typeof scripts[a.value] === 'string');
        break;
      case 'make':
        if (targets === undefined) targets = makeTargets(repo);
        ok = targets ? targets.has(a.value) : false;
        break;
      default:
        ok = null;
    }
    (ok === true ? res.present : ok === false ? res.missing : res.unknown).push(a);
  }
  return res;
}

/** The anchors to record for a rule being saved: the candidates that exist right now. At most 12. */
export function recordAnchors(repo, rule) {
  const candidates = anchorCandidates(rule);
  if (!candidates.length) return [];
  return checkAnchors(repo, rule, candidates).present.slice(0, MAX_ANCHORS);
}

// ---- The local cache (design P6) -------------------------------------------------------------------------
// Anchors are worked out when a rule is saved and kept on this machine, in the plugin's data folder
// (anchors/<project>.json), never in the committed ledger: session start must not rewrite committed files.
// A rule with no cached anchors (saved on another machine or branch) gets them at its first session start here,
// from the code as it is then. The cache entry carries a signature of the rule's text, scope and check, so a
// rule whose line changed is worked out again.

const cachePath = (dir, root) => path.join(dir, 'anchors', `${projectKey(root)}.json`);
export const anchorSig = (rule) =>
  crypto.createHash('sha1').update(JSON.stringify([rule.text, (rule.scope && rule.scope.paths) || [], rule.check || null])).digest('hex').slice(0, 12);

export function loadAnchorCache(dir, root) {
  if (!dir) return {};
  try {
    return JSON.parse(fs.readFileSync(cachePath(dir, root), 'utf8')) || {};
  } catch {
    return {};
  }
}

export function saveAnchorCache(dir, root, cache) {
  if (!dir) return;
  try {
    const p = cachePath(dir, root);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {
    /* fail open: anchors are worked out again next time */
  }
}

/** Keeps a just-saved rule's anchors in the cache. */
export function cacheAnchors(dir, root, rule, anchors) {
  if (!dir) return;
  const cache = loadAnchorCache(dir, root);
  cache[rule.id] = { sig: anchorSig(rule), anchors };
  saveAnchorCache(dir, root, cache);
}

/**
 * Puts each active rule's anchors on it (`rule.anchors`, never saved into the ledger): from the cache, from a
 * version 1 ledger being converted, or, with `repo`, worked out now for rules that have none yet (and cached).
 * Returns how many were worked out now.
 */
export function attachAnchors(ledger, { dir = null, root, repo = null } = {}) {
  const cache = loadAnchorCache(dir, root);
  const fromConversion = ledger.convertedAnchors || {};
  let computed = 0;
  let changed = false;
  for (const r of ledger.rules) {
    if (r.status !== 'active') continue;
    const sig = anchorSig(r);
    const hit = cache[r.id];
    if (hit && hit.sig === sig && Array.isArray(hit.anchors)) {
      r.anchors = hit.anchors;
    } else if (Array.isArray(fromConversion[r.id])) {
      r.anchors = fromConversion[r.id];
      cache[r.id] = { sig, anchors: r.anchors };
      changed = true;
    } else if (repo) {
      r.anchors = recordAnchors(repo, r);
      cache[r.id] = { sig, anchors: r.anchors };
      computed++;
      changed = true;
    }
  }
  if (changed) saveAnchorCache(dir, root, cache);
  return computed;
}

// ---- Repoint suggestions --------------------------------------------------------------------------------

/**
 * Renames git knows about, oldest first: committed history (`git log -M --diff-filter=R`), then the uncommitted
 * ones (`git diff -M HEAD`, which includes a staged `git mv`). [[old, new]].
 */
export function knownRenames(repo) {
  const parse = (out) =>
    (out || '')
      .split('\n')
      .map((l) => l.split('\t'))
      .filter((p) => /^R\d*$/.test(p[0]) && p.length === 3)
      .map((p) => [p[1], p[2]]);
  const history = parse(repo.git('-c', 'core.quotePath=false', 'log', '-M', '--diff-filter=R', '--name-status', '--format=', '-n', '300', 'HEAD')).reverse();
  const pending = parse(repo.git('-c', 'core.quotePath=false', 'diff', '-M', '--name-status', 'HEAD'));
  return [...history, ...pending];
}

const staticPrefix = (glob) => {
  const i = glob.search(GLOB_CHARS);
  const head = i === -1 ? glob : glob.slice(0, i);
  return i === -1 ? head.replace(/\/+$/, '') : head.slice(0, head.lastIndexOf('/') + 1).replace(/\/+$/, '');
};

/** Where a file moved: follows renames in order. Null when git saw no rename from it. */
function followFile(renames, from) {
  let cur = from;
  for (const [o, n] of renames) if (o === cur) cur = n;
  return cur === from ? null : cur;
}

/** Where a folder moved: every rename out of it must agree on the new folder. */
function followDir(renames, dir) {
  const targets = new Set();
  for (const [o, n] of renames) {
    if (!o.startsWith(dir + '/')) continue;
    const rest = o.slice(dir.length);
    if (!n.endsWith(rest)) return null;
    targets.add(n.slice(0, n.length - rest.length));
  }
  return targets.size === 1 ? [...targets][0] : null;
}

/** A file elsewhere with the same name, when there is exactly one. */
function sameName(repo, from) {
  const base = from.split('/').pop();
  if (!FILE_NAME.test(base)) return null;
  const files = repo.files() || [];
  const found = files.filter((f) => f.split('/').pop() === base && f !== from);
  return found.length === 1 ? found[0] : null;
}

/** The new place for one missing path or glob anchor: { from, to } or null. */
export function repointFor(repo, anchor, renames) {
  if (anchor.kind === 'path') {
    const file = followFile(renames, anchor.value);
    if (file && repo.exists(file)) return { from: anchor.value, to: file };
    const dir = followDir(renames, anchor.value);
    if (dir && repo.exists(dir)) return { from: anchor.value, to: dir };
    const same = sameName(repo, anchor.value);
    return same ? { from: anchor.value, to: same, guess: true } : null;
  }
  if (anchor.kind === 'glob') {
    const prefix = staticPrefix(anchor.value);
    if (!prefix) return null;
    const dir = followDir(renames, prefix) || followFile(renames, prefix);
    return dir && repo.exists(dir) ? { from: prefix, to: dir } : null;
  }
  return null;
}

/** Replaces whole path occurrences: `src/api` matches in "src/api/x" but not in "src/apiary". */
export function replacePaths(s, map) {
  let out = String(s);
  for (const { from, to } of [...map].sort((a, b) => b.from.length - a.from.length)) {
    out = out.replace(new RegExp(`(^|[^\\w./-])${esc(from)}(?=$|[^\\w-])`, 'g'), (_, pre) => pre + to);
  }
  return out;
}

/**
 * A scripted repoint for a stale rule: every missing anchor is a path or glob that git saw move. Returns
 * { map, rule } where rule is the replacing rule's input, or null when a script can't suggest one.
 */
export function suggestRepoint(repo, rule, missing, renames = null) {
  if (!missing.length || missing.some((a) => a.kind !== 'path' && a.kind !== 'glob')) return null;
  const moves = renames || knownRenames(repo);
  const map = [];
  for (const a of missing) {
    const m = repointFor(repo, a, moves);
    if (!m) return null;
    if (!map.some((x) => x.from === m.from)) map.push(m);
  }
  return { map: map.map(({ from, to }) => ({ from, to })), rule: repointRule(rule, map) };
}

/** The replacing rule's input for a rule whose paths moved: text, scope and a path expiry with paths swapped. */
export function repointRule(rule, map) {
  const byLength = [...map].sort((a, b) => b.from.length - a.from.length);
  const paths = rule.scope.paths.map((p) => {
    const hit = byLength.find((m) => p === m.from || p.startsWith(m.from + '/'));
    return hit ? hit.to + p.slice(hit.from.length) : p;
  });
  return {
    text: replacePaths(rule.text, map),
    why: rule.why,
    scope: { paths },
    strength: rule.strength,
    expiry: rule.expiry ? { ...rule.expiry, ...(rule.expiry.path ? { path: replacePaths(rule.expiry.path, map) } : {}) } : null,
    check: rule.check,
  };
}

/** True when some active rule has a path or glob anchor: commits and pushes are then worth a stale check. */
export function hasPathAnchors(ledger) {
  return ledger.rules.some((r) => r.status === 'active' && (r.anchors || []).some((a) => a.kind === 'path' || a.kind === 'glob'));
}
