// The one kind of model call the plugin makes (design D3, D11): a cheap headless `claude -p`, never on the hot
// path. No tools, no settings, no MCP, no session saved, run outside the project, with NSIT_NESTED=1 so every
// hook of ours exits at once inside it (no recursion). Callers mask secrets before building the request.
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { EXTRACTION_SYSTEM_PROMPT } from './capture.mjs';

/** Set on the nested `claude -p`, so its own hooks (ours included, if installed) exit at once: no recursion. */
export const NESTED_ENV = 'NSIT_NESTED';

/** Arguments for the one cheap, tool-less, settings-less headless call. */
export function claudeArgs(env = process.env, systemPrompt = EXTRACTION_SYSTEM_PROMPT) {
  return [
    '-p',
    '--model', env.NSIT_CAPTURE_MODEL || 'haiku',
    '--system-prompt', systemPrompt,
    '--tools', '',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--max-turns', '1',
    '--output-format', 'json',
  ];
}

/**
 * Runs the model. Returns its answer text, or null when `claude` is missing, fails or times out: callers then
 * do nothing (fail open).
 */
export function callModel(request, env = process.env, { systemPrompt = EXTRACTION_SYSTEM_PROMPT, timeout = 90_000 } = {}) {
  const r = spawnSync(env.NSIT_CLAUDE_BIN || 'claude', claudeArgs(env, systemPrompt), {
    input: request,
    encoding: 'utf8',
    cwd: os.tmpdir(), // not the project: its CLAUDE.md isn't needed, the rules are in the request
    env: { ...env, [NESTED_ENV]: '1' },
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || !r.stdout) return null;
  try {
    const out = JSON.parse(r.stdout);
    return out.is_error ? null : String(out.result || '');
  } catch {
    return r.stdout;
  }
}
