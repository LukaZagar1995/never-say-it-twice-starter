// Background rewrite drafts for stale rules (design D17), started detached by lib/session.mjs at session start.
// Usage: node redraft.mjs <root> <data dir> <s1> [s2 …]. One cheap model call per item (lib/model.mjs: no tools,
// masked input, NSIT_NESTED set inside it). Never waited for; any failure leaves the item without a draft.
import { draftRewrites } from '../lib/redraft.mjs';
import { NESTED_ENV } from '../lib/model.mjs';

const [root, dir, ...ids] = process.argv.slice(2);
if (!process.env[NESTED_ENV] && root && dir && ids.length) {
  try {
    draftRewrites(root, dir, ids);
  } catch {
    /* fail open */
  }
}
process.exit(0);
