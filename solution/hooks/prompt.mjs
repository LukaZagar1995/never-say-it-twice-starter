// UserPromptSubmit entry, reached only through hooks/prompt.sh's fast path. Prints context or nothing.
import { onPrompt, readInput } from '../lib/hooks.mjs';

try {
  const out = onPrompt(readInput());
  if (out) process.stdout.write(out + '\n');
} catch {
  // fail open: the prompt goes through untouched
}
process.exit(0);
