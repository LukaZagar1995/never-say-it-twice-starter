// PreToolUse entry, reached only through hooks/pretool.sh's fast path. Prints a deny decision or nothing.
import { readInput } from '../lib/hooks.mjs';
import { onBash, onEdit, onTool } from '../lib/checkpoint.mjs';

try {
  const input = readInput();
  const run = { bash: onBash, edit: onEdit, tool: onTool }[process.argv[2]];
  const out = input && run ? run(input) : '';
  if (out) process.stdout.write(out + '\n');
} catch {
  // fail open: the tool call goes through untouched
}
process.exit(0);
