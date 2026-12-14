// A read-only, memoised view of the project for the session-start checks (design D16, D17): local git and the
// file system only, no network. Every lookup fails soft (null / empty), so a missing git or an odd repository
// makes the checks "unsure", and unsure never expires or flags anything.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function runGit(args, cwd, { timeout = 10_000 } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
      timeout,
    });
  } catch {
    return null;
  }
}

/** Like runGit, but tells "no match" (exit 1) apart from failure: { status, out }. status null: git failed. */
export function runGitStatus(args, cwd, { timeout = 10_000 } = {}) {
  try {
    return { status: 0, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024, timeout }) };
  } catch (err) {
    return { status: err && err.status === 1 && !err.signal ? 1 : null, out: '' };
  }
}

const read = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** The project at `root`. Each expensive answer is computed at most once. */
export function openRepo(root) {
  const memo = new Map();
  const once = (key, fn) => {
    if (!memo.has(key)) memo.set(key, fn());
    return memo.get(key);
  };
  const git = (...args) => runGit(args, root);
  /** Tracked and untracked (not ignored) files, repo-relative. Null outside git. */
  const files = () =>
    once('files', () => {
      const out = git('-c', 'core.quotePath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard');
      if (out == null) return null;
      return [...new Set(out.split('\0').filter(Boolean))].filter((f) => fs.existsSync(path.join(root, f)));
    });
  /** Every branch and remote ref: { sha: Map ref -> commit, sym: Map ref -> target, tips: Set of commits }. */
  const refs = () =>
    once('refs', () => {
      const out = git('for-each-ref', '--format=%(objectname) %(refname) %(symref)', 'refs/heads', 'refs/remotes');
      if (out == null) return null;
      const sha = new Map();
      const sym = new Map();
      for (const line of out.split('\n').filter(Boolean)) {
        const [id, ref, target] = line.split(' ');
        if (target) sym.set(ref, target);
        else sha.set(ref, id);
      }
      for (const [ref, target] of sym) if (sha.has(target)) sha.set(ref, sha.get(target));
      return { sha, sym, tips: new Set(sha.values()) };
    });
  /** The commits of the branch and remote refs reachable from `commit`. */
  const mergedInto = (commit) =>
    once(`merged:${commit}`, () => {
      const out = git('for-each-ref', `--merged=${commit}`, '--format=%(objectname)', 'refs/heads', 'refs/remotes');
      return out == null ? null : new Set(out.split('\n').filter(Boolean));
    });
  return {
    root,
    git,
    gitStatus: (...args) => runGitStatus(args, root),
    exists: (rel) => fs.existsSync(path.join(root, rel)),
    read: (rel) => once(`read:${rel}`, () => read(path.join(root, rel))),
    isRepo: () => files() !== null,
    files,
    /** A commit id for a ref or commit, or null. Branch refs come from one `for-each-ref` for all of them. */
    resolve: (ref) => once(`ref:${ref}`, () => {
      const r = refs();
      if (r && ref.startsWith('refs/')) return r.sha.get(ref) || null;
      const out = git('rev-parse', '--verify', '-q', `${ref}^{commit}`);
      return out ? out.trim() : null;
    }),
    /** Where a symbolic ref such as refs/remotes/origin/HEAD points, or null. */
    symref: (ref) => {
      const r = refs();
      return (r && r.sym.get(ref)) || null;
    },
    /** True / false: is commit `a` reachable from commit `b`? Null when git can't tell. */
    isAncestor: (a, b) =>
      once(`anc:${a}:${b}`, () => {
        // Branch tips: one `for-each-ref --merged` per target answers for all of them.
        const r = refs();
        const merged = mergedInto(b);
        if (r && merged && r.tips.has(a)) return merged.has(a);
        try {
          execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, stdio: 'ignore', timeout: 10_000 });
          return true;
        } catch (err) {
          return err && err.status === 1 ? false : null;
        }
      }),
    packageJson: () =>
      once('pkg', () => {
        const raw = read(path.join(root, 'package.json'));
        if (raw == null) return { missing: true };
        try {
          return { data: JSON.parse(raw) };
        } catch {
          return { broken: true };
        }
      }),
  };
}
