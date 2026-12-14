// The one kind of model call the plugin makes (design D3, D11): a cheap headless `claude -p`, never on the hot
// path. No tools, no settings, no MCP, no session saved, run outside the project, with NSIT_NESTED=1 so every
// hook of ours exits at once inside it (no recursion). Callers mask secrets before building the request.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

/** Set on the nested `claude -p`, so its own hooks (ours included, if installed) exit at once: no recursion. */
export const NESTED_ENV = 'NSIT_NESTED';

/** Arguments for the one cheap, tool-less, settings-less headless call. Each caller brings its own system prompt
 * (capture's is the default through lib/hooks.mjs), so this module stays light to load. */
export function claudeArgs(env = process.env, systemPrompt = '') {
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
export function callModel(request, env = process.env, { systemPrompt = '', timeout = 90_000 } = {}) {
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

/**
 * A model call whose answer is kept in the plugin's data folder (`reviews/<hash>.json`), so the same request
 * (`git push`, then `gh pr create` on the same diff) calls the model once. Returns the answer, or null (fail open).
 * `model` replaces the real call in tests; `valid(answer)` false: the answer is used once but not kept.
 */
export function cachedCall(request, { dir = null, env = process.env, systemPrompt, timeout = 60_000, model = null, valid = () => true } = {}) {
  const key = crypto.createHash('sha1').update(systemPrompt + '\n\n' + request).digest('hex').slice(0, 20);
  const cache = dir ? path.join(dir, 'reviews', `${key}.json`) : null;
  if (cache) {
    try {
      return JSON.parse(fs.readFileSync(cache, 'utf8')).answer;
    } catch {
      /* not cached yet */
    }
  }
  const answer = (model || ((req) => callModel(req, env, { systemPrompt, timeout })))(request, env);
  if (answer == null) return null;
  if (cache && valid(answer)) {
    try {
      fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
      fs.writeFileSync(cache, JSON.stringify({ at: new Date().toISOString(), answer: String(answer).slice(0, 20_000) }), { mode: 0o600 });
    } catch {
      /* no cache: fine */
    }
  }
  return answer;
}
