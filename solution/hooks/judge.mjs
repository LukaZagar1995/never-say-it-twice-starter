// Background step started by session start (lib/branches.mjs startJudging), detached: asks a model whether rules
// that met in a merge are the same or contradict (design P3). Usage: node hooks/judge.mjs <root> <data folder>.
// Fails silently: a pair with no answer is asked again at a later session start.
import { judgeMergedPairs } from '../lib/branches.mjs';

try {
  const [root, dir] = process.argv.slice(2);
  if (root && dir && !process.env.NSIT_NESTED) judgeMergedPairs(root, dir);
} catch {
  /* fail open */
}
process.exit(0);
