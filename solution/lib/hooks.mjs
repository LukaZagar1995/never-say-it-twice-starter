// The capture hooks' logic (design D3, D12). The shell fast paths in hooks/ call these only when there is
// something to do. Both fail open: any error means "do nothing", never a broken or slower session.
import fs from 'node:fs';
import { projectRoot } from './git.mjs';
import { loadLedger, activeRules } from './ledger.mjs';
import { maskSensitive } from './redact.mjs';
import { candidateSentences, extractionRequest, parseModelOutput, cleanDrafts, EXTRACTION_SYSTEM_PROMPT } from './capture.mjs';
import { NESTED_ENV, callModel as rawCall, claudeArgs as rawArgs } from './model.mjs';
import { testingPromptReport } from './checkpoint.mjs';
import { draftLessons, isBugReport, flagBug } from './lessons.mjs';
import { markTurn, takeTurn, loadPending, addPending, markOffered, rewakeMessage, pendingContext } from './pending.mjs';

export { NESTED_ENV };
/** The model call for capture: the extraction prompt unless another one is given (lessons bring their own). */
export const callModel = (request, env = process.env, opts = {}) => rawCall(request, env, { systemPrompt: EXTRACTION_SYSTEM_PROMPT, ...opts });
export const claudeArgs = (env = process.env, systemPrompt = EXTRACTION_SYSTEM_PROMPT) => rawArgs(env, systemPrompt);

const rootFor = (input, env) => projectRoot(input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd());

/**
 * UserPromptSubmit. Marks the turn when the prompt holds a rule-like, non-temporary sentence. Returns the text
 * to add as context: empty, except
 *   - once per session when a batch is waiting that this session wasn't offered;
 *   - when the user is about to test ("test it", "the feature is done") and the uncommitted changes break a
 *     checkable rule (design D10, D10b): a short report, never a block.
 */
export function onPrompt(input, env = process.env) {
  if (env[NESTED_ENV]) return '';
  const dir = env.CLAUDE_PLUGIN_DATA;
  if (!dir || !input || !input.session_id) return '';
  const root = rootFor(input, env);
  const candidates = candidateSentences(input.prompt);
  if (candidates.length) markTurn(dir, input.session_id, { root, prompt: input.prompt, candidates });
  // "There's a bug", "this broke", "regression": a commit later in this session is treated as the fix (D18).
  if (isBugReport(input.prompt)) flagBug(dir, input.session_id, root);

  const out = [];
  try {
    const report = testingPromptReport(input, { root, dir });
    if (report) out.push(report);
  } catch {
    /* fail open */
  }
  // Offered once per session. Violations are left for the next session (or the next capture) rather than
  // interrupting the session that just recorded them: Claude already told the user when it was blocked.
  const pending = loadPending(dir, root);
  const sid = String(input.session_id).replace(/[^A-Za-z0-9_-]/g, '');
  const offerViolations = pending.violations.some((v) => v.sessionId !== sid);
  const found = pending.stale.length || pending.revisits.length || pending.branches.length || pending.merged.length;
  if ((pending.drafts.length || offerViolations || found) && !pending.offered[input.session_id]) {
    markOffered(dir, root, input.session_id);
    out.push(pendingContext(pending.drafts, pending.violations, pending));
  }
  return out.join('\n\n');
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
  const transcript = input.transcript_path ? recentMessages(input.transcript_path) : [];
  const recent = transcript
    .filter((m) => m.text !== reply && !prompts.includes(maskSensitive(m.text).slice(0, 2000)))
    .slice(-4);
  const drafts = [];
  if ((turn.candidates || []).length) {
    const request = extractionRequest({
      rules: activeRules(ledger),
      recent,
      prompts,
      candidates: turn.candidates || [],
      reply,
      today: now.toISOString().slice(0, 10),
    });
    const answer = model(request, env);
    if (answer != null) drafts.push(...cleanDrafts(parseModelOutput(answer), { ledger, pending: pending.drafts }));
  }
  // Lessons from what went wrong this turn (D18): a failed-then-worked pair, a repeat, a bug-fix commit.
  if ((turn.lessons || []).length) {
    try {
      drafts.push(...draftLessons(turn.lessons, {
        root, sid: input.session_id, dir, ledger, pending: [...pending.drafts, ...drafts], rules: activeRules(ledger),
        recent: [...transcript].slice(-4), model, env,
      }));
    } catch {
      /* fail open: no lesson this time */
    }
  }
  if (!drafts.length) return { code: 0 };
  const added = addPending(dir, root, drafts, { sessionId: input.session_id, now });
  markOffered(dir, root, input.session_id, now);
  const after = loadPending(dir, root, { now });
  return { code: 2, message: rewakeMessage(added, after.violations, after) };
}

/** Reads the hook's JSON input from stdin. */
export function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return null;
  }
}
