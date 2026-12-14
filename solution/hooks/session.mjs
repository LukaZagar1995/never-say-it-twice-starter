// SessionStart entry, reached only through hooks/session.sh when the project has active rules.
// Prints the hook's JSON with a short additionalContext, or nothing when nothing expired, went stale or is due.
import fs from 'node:fs';
import { onSessionStart } from '../lib/session.mjs';

try {
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8')) || {};
  } catch {
    /* no input: still check, nothing to mark as offered */
  }
  const context = onSessionStart(input);
  if (context) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }) + '\n');
  }
} catch {
  // fail open: the session starts untouched
}
process.exit(0);
