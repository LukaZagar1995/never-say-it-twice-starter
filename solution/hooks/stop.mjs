// Stop entry (async, asyncRewake), reached only through hooks/stop.sh for a marked turn.
// Exit 2 with a short message on stderr wakes Claude to offer the captured batch; anything else is silent.
import { onStop, readInput } from '../lib/hooks.mjs';

let code = 0;
try {
  const r = onStop(readInput());
  if (r.code === 2 && r.message) {
    process.stderr.write(r.message + '\n');
    code = 2;
  }
} catch {
  code = 0; // fail open
}
process.exit(code);
