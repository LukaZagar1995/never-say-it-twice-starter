// Local git lookups only: no network. Used to find the project root and to trace a rule back to
// the branch and commit it was agreed on (design D13).
import { execFileSync } from 'node:child_process';

function git(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** The folder the ledger and generated files belong to: NSIT_PROJECT_DIR, else the git top level, else cwd. */
export function projectRoot(cwd = process.cwd()) {
  return process.env.NSIT_PROJECT_DIR || git(['rev-parse', '--show-toplevel'], cwd) || cwd;
}

/** A ticket key such as PROJ-123 in a branch name or commit subject, kept as plain text. */
export function ticketIn(text) {
  const m = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/.exec(text || '');
  return m ? m[1] : null;
}

/** Where we are right now: branch, short commit and any ticket key in them. Every field may be null. */
export function gitInfo(root) {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  const commit = git(['rev-parse', '--short', 'HEAD'], root);
  const subject = commit ? git(['log', '-1', '--format=%s'], root) : null;
  return {
    branch: branch && branch !== 'HEAD' ? branch : null,
    commit: commit || null,
    ticket: ticketIn(branch) || ticketIn(subject),
  };
}
