// PostToolUse / PostToolUseFailure entry on Bash, reached only through hooks/posttool.sh's fast path.
// Records a failure or marks the turn for a lesson (lib/lessons.mjs). Prints nothing: no context, no block.
import fs from 'node:fs';
import { onPostTool } from '../lib/lessons.mjs';

try {
  let input = null;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    /* not JSON: nothing to do */
  }
  if (input) onPostTool(input, process.argv[2] === 'fail' ? 'fail' : 'ok');
} catch {
  // fail open: nothing recorded
}
process.exit(0);
