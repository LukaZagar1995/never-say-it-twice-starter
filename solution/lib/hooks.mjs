// The capture hooks' logic (design D3, D12). The shell fast paths in hooks/ call these only when there is
// something to do. Both fail open: any error means "do nothing", never a broken or slower session.
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { projectRoot } from './git.mjs';
import { loadLedger, activeRules } from './ledger.mjs';
import { maskSensitive } from './redact.mjs';
import { candidateSentences, extractionRequest, parseModelOutput, cleanDrafts, EXTRACTION_SYSTEM_PROMPT } from './capture.mjs';
import { markTurn, takeTurn, loadPending, addPending, markOffered, rewakeMessage, pendingContext } from './pending.mjs';

/** Set on the nested `claude -p`, so its own hooks (ours included, if installed) exit at once: no recursion. */
export const NESTED_ENV = 'NSIT_NESTED';

const rootFor = (input, env) => projectRoot(input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd());

/**
 * UserPromptSubmit. Marks the turn when the prompt holds a rule-like, non-temporary sentence. Returns the text
 * to add as context: empty, except once per session when a batch is waiting that this session wasn't offered.
 */
export function onPrompt(input, env = process.env) {
  if (env[NESTED_ENV]) return '';
  const dir = env.CLAUDE_PLUGIN_DATA;
  if (!dir || !input || !input.session_id) return '';
  const root = rootFor(input, env);
  const candidates = candidateSentences(input.prompt);
  if (candidates.length) markTurn(dir, input.session_id, { root, prompt: input.prompt, candidates });

  const pending = loadPending(dir, root);
  if (!pending.drafts.length || pending.offered[input.session_id]) return '';
  markOffered(dir, root, input.session_id);
  return pendingContext(pending.drafts);
}

/** The last few user and assistant text messages from the transcript. Best effort: its format is internal. */
export function recentMessages(transcriptPath, { maxBytes = 200_000, count = 6 } = {}) {
  try {
    const size = fs.statSync(transcriptPath).size;
    const fd = fs.openSync(transcriptPath, 'r');
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const out = [];
    for (const line of buf.toString('utf8').split('\n')) {
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (!o || (o.type !== 'user' && o.type !== 'assistant') || o.isMeta || !o.message) continue;
      const c = o.message.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
      if (text.trim() && !text.startsWith('<')) out.push({ role: o.type, text: text.trim() });
    }
    return out.slice(-count);
  } catch {
    return [];
  }
}

/** Arguments for the one cheap, tool-less, settings-less headless call. */
export function claudeArgs(env = process.env) {
  return [
    '-p',
    '--model', env.NSIT_CAPTURE_MODEL || 'haiku',
    '--system-prompt', EXTRACTION_SYSTEM_PROMPT,
    '--tools', '',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--max-turns', '1',
    '--output-format', 'json',
  ];
}

/** Runs the extraction model. Returns its answer text, or null when `claude` is missing or the call fails. */
export function callModel(request, env = process.env) {
  const r = spawnSync(env.NSIT_CLAUDE_BIN || 'claude', claudeArgs(env), {
    input: request,
    encoding: 'utf8',
    cwd: os.tmpdir(), // not the project: its CLAUDE.md isn't needed, the rules are in the request
    env: { ...env, [NESTED_ENV]: '1' },
    timeout: 90_000,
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
 * Stop (async, asyncRewake). For a marked turn only: extracts drafts with the model, cleans them and keeps them
 * as pending. Returns { code, message }: code 2 with a short message wakes Claude to offer the batch.
 */
export function onStop(input, env = process.env, { model = callModel, now = new Date() } = {}) {
  if (env[NESTED_ENV]) return { code: 0 };
  const dir = env.CLAUDE_PLUGIN_DATA;
  if (!dir || !input || !input.session_id) return { code: 0 };
  const turn = takeTurn(dir, input.session_id);
  if (!turn) return { code: 0 };
  const root = turn.root || rootFor(input, env);
  const ledger = loadLedger(root);
  const pending = loadPending(dir, root, { now });

  const prompts = turn.prompts || [];
  const reply = input.last_assistant_message || '';
  // Earlier context, so "don't do that again" can be understood. This turn's prompt and reply come separately.
  const recent = (input.transcript_path ? recentMessages(input.transcript_path) : [])
    .filter((m) => m.text !== reply && !prompts.includes(maskSensitive(m.text).slice(0, 2000)))
    .slice(-4);
  const request = extractionRequest({
    rules: activeRules(ledger),
    recent,
    prompts,
    candidates: turn.candidates || [],
    reply,
    today: now.toISOString().slice(0, 10),
  });
  const answer = model(request, env);
  if (answer == null) return { code: 0 };
  const drafts = cleanDrafts(parseModelOutput(answer), { ledger, pending: pending.drafts });
  if (!drafts.length) return { code: 0 };
  const added = addPending(dir, root, drafts, { sessionId: input.session_id, now });
  markOffered(dir, root, input.session_id, now);
  return { code: 2, message: rewakeMessage(added) };
}

/** Reads the hook's JSON input from stdin. */
export function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return null;
  }
}
