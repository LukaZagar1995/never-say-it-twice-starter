// Expiry conditions (design D16), checked at session start by local scripts only: git, package.json and the
// lockfile on disk. No registry lookups, no network. Each check answers
//   { state: 'expired', reason }   the agreed end condition is met: the rule expires automatically;
//   { state: 'revisit', reason }   a revisit date was reached: not an expiry, it goes into the approval batch;
//   { state: 'ok' }                still applies;
//   { state: 'unsure', reason }    can't tell (no git, unreadable package.json, a branch we can't find…).
// Unsure never expires anything.
import fs from 'node:fs';
import path from 'node:path';
import { inScope } from './checks.mjs';
import { projectKey } from './pending.mjs';
import { revisitDue } from './ledger.mjs';

const GLOB_CHARS = /[*?[{]/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- Branch merged ---------------------------------------------------------------------------------------

/** The default branch's refs: origin/HEAD's target and the local branch of the same name, else main / master. */
export function defaultRefs(repo) {
  const out = [];
  const head = repo.symref('refs/remotes/origin/HEAD') || '';
  const names = head ? [head.split('/').pop()] : ['main', 'master'];
  if (head) out.push({ ref: head, name: names[0] });
  for (const n of names) {
    for (const ref of [`refs/heads/${n}`, `refs/remotes/origin/${n}`]) {
      if (!out.some((o) => o.ref === ref)) out.push({ ref, name: n });
    }
  }
  return out.map((o) => ({ ...o, tip: repo.resolve(o.ref) })).filter((o) => o.tip);
}

/** Branch tips seen at earlier session starts, so a branch deleted after its merge can still be recognised. */
const tipsPath = (dir, root) => path.join(dir, 'branches', `${projectKey(root)}.json`);

export function loadTips(dir, root) {
  if (!dir) return {};
  try {
    return JSON.parse(fs.readFileSync(tipsPath(dir, root), 'utf8')) || {};
  } catch {
    return {};
  }
}

export function saveTips(dir, root, tips) {
  if (!dir) return;
  try {
    const p = tipsPath(dir, root);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, JSON.stringify(tips) + '\n', { mode: 0o600 });
  } catch {
    /* fail open: only deleted-branch detection is weaker */
  }
}

/** A merge commit on the default branch whose subject names the branch: its second parent is the branch's tip. */
function tipFromMergeCommit(repo, branch, defs) {
  const re = new RegExp(
    `^Merge (?:branch|remote-tracking branch) '(?:origin/)?${esc(branch)}'|^Merge pull request #\\d+ from \\S+?/${esc(branch)}(?:\\s|$)`
  );
  for (const d of defs) {
    const log = repo.git('log', '--merges', '-n', '500', '--format=%P%x09%s', d.tip) || '';
    for (const line of log.split('\n')) {
      const [parents, subject] = line.split('\t');
      if (!subject || !re.test(subject)) continue;
      const second = parents.split(' ')[1];
      if (second) return second;
    }
  }
  return null;
}

/** True when a merge commit on the default branch has `tip` as a merged-in (non-first) parent. */
function mergedByMergeCommit(repo, tip, def) {
  const out = repo.git('rev-list', '--merges', '--parents', '-n', '500', def.tip) || '';
  return out.split('\n').some((l) => l.split(' ').slice(2).includes(tip));
}

/**
 * Is `branch` merged into the default branch? Merged means its tip is reachable from the default branch, with
 * evidence it was real work merged in rather than a branch made with no commits of its own:
 *   - a merge commit on the default branch merged that tip in, or
 *   - an earlier session start saw the branch ahead of the default branch (remembered in `tips`).
 * A deleted branch counts when its remembered tip, or the tip a "Merge branch '…'" / "Merge pull request … from
 * …/<branch>" commit names, is reachable. A squash merge, or a fast-forward no session saw coming, is unsure:
 * the rule stays.
 */
export function branchMerged(repo, rule, { tips = {} } = {}) {
  const branch = rule.expiry.branch;
  if (!repo.isRepo()) return { state: 'unsure', reason: 'not a git repository' };
  const defs = defaultRefs(repo);
  if (!defs.length) return { state: 'unsure', reason: 'no default branch found' };
  if (defs.some((d) => d.name === branch)) return { state: 'unsure', reason: `${branch} is the default branch` };

  const seen = typeof tips[branch] === 'string' ? { tip: tips[branch], ahead: false } : tips[branch] || null;
  let tip = repo.resolve(`refs/heads/${branch}`) || repo.resolve(`refs/remotes/origin/${branch}`);
  const live = Boolean(tip);
  let named = false;
  if (!live) {
    tip = seen && repo.resolve(seen.tip);
    if (!tip) {
      tip = tipFromMergeCommit(repo, branch, defs);
      named = Boolean(tip);
    }
  }
  if (!tip) return { state: 'unsure', reason: `branch ${branch} not found` };

  const reach = defs.map((d) => repo.isAncestor(tip, d.tip));
  const into = defs.find((d, i) => reach[i] === true);
  if (live) {
    const ahead = reach.every((r) => r === false);
    tips[branch] = { tip, ahead: ahead || Boolean(seen && seen.ahead) };
  }
  if (!into) return reach.some((r) => r == null) ? { state: 'unsure', reason: 'git could not compare' } : { state: 'ok' };

  const evidence = named || (seen && seen.ahead) || mergedByMergeCommit(repo, tip, into);
  if (!evidence) return { state: 'unsure', reason: `${branch} has no commits merged in that git can show` };
  return { state: 'expired', reason: `${branch} is merged into ${into.name}${live ? '' : ' (branch deleted)'}` };
}

// ---- Paths ----------------------------------------------------------------------------------------------

function pathPresent(repo, p) {
  if (!GLOB_CHARS.test(p)) return repo.exists(p);
  const files = repo.files();
  return files ? files.some((f) => inScope([p], f)) : null;
}

export function pathCondition(repo, rule) {
  const { kind, path: p } = rule.expiry;
  const present = pathPresent(repo, p);
  if (present == null) return { state: 'unsure', reason: 'could not list files' };
  if (kind === 'path-exists') return present ? { state: 'expired', reason: `${p} exists` } : { state: 'ok' };
  return present ? { state: 'ok' } : { state: 'expired', reason: `${p} is gone` };
}

// ---- Dependencies ---------------------------------------------------------------------------------------

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'];
const VERSION = /^v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(-[0-9A-Za-z.-]+)?/;

/** [major, minor, patch, prerelease?], or null. */
export function parseVersion(v) {
  const m = VERSION.exec(String(v || '').trim());
  if (!m) return null;
  const n = (x) => (x == null || x === 'x' || x === '*' ? 0 : Number(x));
  return [n(m[1]), n(m[2]), n(m[3]), m[4] ? m[4].slice(1) : null];
}

/** -1, 0 or 1. A prerelease sorts before its release (2.0.0-beta < 2.0.0). */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  if (a[3] && !b[3]) return -1;
  if (!a[3] && b[3]) return 1;
  return 0;
}

/** The lowest version a package.json range allows, or null when that isn't clear (tags, URLs, unions). */
export function minVersion(range) {
  const r = String(range || '').trim();
  if (!r || /\|\||\s-\s|^[<*]|^(latest|next|workspace:|file:|link:|git|https?:|npm:)/.test(r) || r.includes('/')) return null;
  return parseVersion(r.replace(/^(\^|~|>=|=|v)\s*/, ''));
}

/** The version of `name` a lockfile records, from its text. Null when not there. */
export function lockVersion(file, text, name) {
  if (!text) return null;
  if (file.endsWith('.json')) {
    try {
      const lock = JSON.parse(text);
      const v = (lock.packages && lock.packages[`node_modules/${name}`] && lock.packages[`node_modules/${name}`].version) ||
        (lock.dependencies && lock.dependencies[name] && lock.dependencies[name].version);
      return v || null;
    } catch {
      return null;
    }
  }
  const n = esc(name);
  const patterns =
    file === 'pnpm-lock.yaml'
      ? [new RegExp(`^\\s+['"]?/?${n}[@/](\\d+\\.\\d+\\.\\d+[^:'"(\\s]*)`, 'm'), new RegExp(`^\\s+['"]?${n}['"]?:\\n(?:\\s+specifier:.*\\n)?\\s+version:\\s*['"]?(\\d+\\.\\d+\\.\\d+[^'"(\\s]*)`, 'm')]
      : file === 'yarn.lock'
        ? [new RegExp(`^"?${n}@[^\\n]*:\\n(?:[ \\t]+[^\\n]*\\n)*?[ \\t]+version:?\\s+"?(\\d+\\.\\d+\\.\\d+[^"\\s]*)`, 'm')]
        : [new RegExp(`"${n}@(\\d+\\.\\d+\\.\\d+[^"]*)"`)];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[1];
  }
  return null;
}

/** What package.json and the lockfile say about a package. */
export function dependencyState(repo, name) {
  const pkg = repo.packageJson();
  const data = pkg.data || null;
  let range = null;
  for (const f of DEP_FIELDS) if (data && data[f] && typeof data[f][name] === 'string') range = range || data[f][name];
  let locked = null;
  let lockRead = false;
  for (const f of LOCKFILES) {
    const text = repo.read(f);
    if (text == null) continue;
    lockRead = true;
    locked = locked || lockVersion(f, text, name);
  }
  return { pkgOk: Boolean(data), pkgBroken: Boolean(pkg.broken), range, locked, lockRead };
}

export function dependencyCondition(repo, rule) {
  const { package: name } = rule.expiry;
  const condition = String(rule.expiry.condition || 'present').replace(/\s+/g, '');
  const s = dependencyState(repo, name);
  if (s.pkgBroken) return { state: 'unsure', reason: 'package.json is unreadable' };
  const known = s.pkgOk || s.lockRead;
  const present = Boolean(s.range || s.locked);
  if (!known) return { state: 'unsure', reason: 'no package.json or lockfile' };
  if (condition === 'present') return present ? { state: 'expired', reason: `${name} is a dependency now` } : { state: 'ok' };
  if (condition === 'absent') return present ? { state: 'ok' } : { state: 'expired', reason: `${name} is no longer a dependency` };
  const want = parseVersion(condition.replace(/^>=/, ''));
  if (!want) return { state: 'unsure', reason: `unreadable condition ${condition}` };
  if (!present) return { state: 'ok' };
  const have = s.locked ? parseVersion(s.locked) : minVersion(s.range);
  if (!have) return { state: 'unsure', reason: `no clear version for ${name}` };
  const label = s.locked || s.range;
  return compareVersions(have, want) >= 0
    ? { state: 'expired', reason: `${name} is at ${label} (${condition})` }
    : { state: 'ok' };
}

// ---- All kinds ------------------------------------------------------------------------------------------

/** Checks one rule's expiry. `today` is YYYY-MM-DD. Never throws: an error is "unsure". */
export function checkExpiry(repo, rule, { today, tips = {} } = {}) {
  const e = rule.expiry;
  if (!e) return { state: 'ok' };
  try {
    switch (e.kind) {
      case 'revisit':
        return revisitDue(rule, today) ? { state: 'revisit', reason: `revisit date ${e.date} reached` } : { state: 'ok' };
      case 'branch-merged':
        return branchMerged(repo, rule, { tips });
      case 'path-exists':
      case 'path-gone':
        return pathCondition(repo, rule);
      case 'dependency':
        return dependencyCondition(repo, rule);
      default:
        return { state: 'unsure', reason: `unknown expiry ${e.kind}` };
    }
  } catch (err) {
    return { state: 'unsure', reason: err.message };
  }
}
