// PostToolUse / PostToolUseFailure entry on Bash, reached only through hooks/posttool.sh's fast path.
//   default:   records a failure or marks the turn for a lesson (lib/lessons.mjs). Prints nothing.
//   conflict:  a merge, pull or rebase stopped on conflicts: the rule files are merged rule by rule (P11b) and
//              Claude gets a short note (additionalContext). Nothing when no rule file is conflicted.
import fs from 'node:fs';
import { onPostTool } from '../lib/lessons.mjs';

try {
  let input = null;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    /* not JSON: nothing to do */
  }
  const mode = process.argv[2] === 'fail' ? 'fail' : 'ok';
  if (input && process.argv[3] === 'conflict') {
    const { onConflict } = await import('../lib/resolve.mjs');
    const text = onConflict(input);
    if (text) {
      const hookEventName = mode === 'fail' ? 'PostToolUseFailure' : 'PostToolUse';
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }) + '\n');
    }
  } else if (input) onPostTool(input, mode);
} catch {
  // fail open: nothing recorded
}
process.exit(0);
