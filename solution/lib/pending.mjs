// Local, never-committed state for capture (design D2, D12), kept in the plugin's data folder:
//   turns/<session>.json     a turn whose prompt looked rule-like; the Stop hook takes it and deletes it.
//   pending/<project>.json   drafts waiting for Approve / Review / Don't do anything. Never written into the
//                            project: until approved they apply to the current session only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { maskSensitive } from './redact.mjs';

export const PLUGIN_NAME = 'never-say-it-twice';
const PENDING_MAX_AGE_DAYS = 14;

/** A short stable key for a project folder, so pending drafts of different projects never mix. */
export function projectKey(root) {
  let real = path.resolve(root);
  try {
    real = fs.realpathSync(real); // /var and /private/var, symlinked checkouts: one project, one key
  } catch {
    /* a folder that doesn't exist (tests) keeps its plain path */
  }
  return crypto.createHash('sha1').update(real).digest('hex').slice(0, 16);
}

const safeId = (id) => String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);

/**
 * The plugin's data folder. Hooks get CLAUDE_PLUGIN_DATA from Claude Code; the Bash tool (where `nsit` runs)
 * does not, so `nsit` looks for the plugin's folder under ~/.claude/plugins/data, preferring the one that holds
 * pending drafts for this project.
 */
export function dataDir({ env = process.env, root = null } = {}) {
  if (env.CLAUDE_PLUGIN_DATA) return env.CLAUDE_PLUGIN_DATA;
  if (env.NSIT_DATA_DIR) return env.NSIT_DATA_DIR;
  const base = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'data');
  let names;
  try {
    names = fs.readdirSync(base).filter((n) => n === PLUGIN_NAME || n.startsWith(`${PLUGIN_NAME}-`));
  } catch {
    return null;
  }
  const dirs = names.map((n) => path.join(base, n));
  if (root) {
    const withPending = dirs.find((d) => fs.existsSync(path.join(d, 'pending', `${projectKey(root)}.json`)));
    if (withPending) return withPending;
  }
  const mtime = (d) => {
    try {
      return fs.statSync(d).mtimeMs;
    } catch {
      return 0;
    }
  };
  return dirs.sort((a, b) => mtime(b) - mtime(a))[0] || null;
}

function writeJson(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// ---- Marked turns ---------------------------------------------------------------------------------------

const turnPath = (dir, sessionId) => path.join(dir, 'turns', `${safeId(sessionId)}.json`);

/** Marks this session's current turn as a capture candidate. Prompts are masked and clipped before they're kept. */
export function markTurn(dir, sessionId, { root, prompt, candidates }) {
  if (!safeId(sessionId)) return;
  const p = turnPath(dir, sessionId);
  const prev = readJson(p);
  const turn = prev && prev.root === root ? prev : { root, prompts: [], candidates: [] };
  turn.prompts.push(maskSensitive(String(prompt || '')).slice(0, 2000));
  turn.candidates.push(...candidates.map(maskSensitive));
  turn.at = new Date().toISOString();
  writeJson(p, turn);
}

/** Takes (reads and deletes) the marked turn, so it is processed at most once. Null when the turn wasn't marked. */
export function takeTurn(dir, sessionId) {
  if (!safeId(sessionId)) return null;
  const p = turnPath(dir, sessionId);
  const turn = readJson(p);
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* fail open */
  }
  return turn;
}

// ---- Pending drafts -------------------------------------------------------------------------------------

const pendingPath = (dir, root) => path.join(dir, 'pending', `${projectKey(root)}.json`);

export function loadPending(dir, root, { now = new Date() } = {}) {
  const data = (dir && readJson(pendingPath(dir, root))) || null;
  const empty = { root, drafts: [], offered: {} };
  if (!data || !Array.isArray(data.drafts)) return empty;
  const cutoff = now.getTime() - PENDING_MAX_AGE_DAYS * 86400e3;
  data.drafts = data.drafts.filter((d) => Date.parse(d.capturedAt || 0) >= cutoff);
  data.offered = data.offered || {};
  return data;
}

export function savePending(dir, root, data) {
  const p = pendingPath(dir, root);
  if (!data.drafts.length) {
    fs.rmSync(p, { force: true });
    return;
  }
  writeJson(p, data);
}

/** Adds cleaned drafts, numbering them p1, p2… after any already pending. Returns the drafts added. */
export function addPending(dir, root, drafts, { sessionId, now = new Date() } = {}) {
  const data = loadPending(dir, root, { now });
  let n = data.drafts.reduce((m, d) => Math.max(m, Number(String(d.pid).slice(1)) || 0), 0);
  const added = drafts.map((d) => ({ pid: `p${++n}`, ...d, sessionId: safeId(sessionId), capturedAt: now.toISOString() }));
  data.drafts.push(...added);
  savePending(dir, root, data);
  return added;
}

/** Removes the drafts with these ids (all when none given). Returns the removed drafts. */
export function removePending(dir, root, pids = []) {
  const data = loadPending(dir, root);
  const pick = (d) => !pids.length || pids.includes(d.pid);
  const removed = data.drafts.filter(pick);
  data.drafts = data.drafts.filter((d) => !pick(d));
  savePending(dir, root, data);
  return removed;
}

/** Records that the batch was put in front of this session, so it is offered at most once per session. */
export function markOffered(dir, root, sessionId, now = new Date()) {
  const data = loadPending(dir, root);
  if (!data.drafts.length) return;
  data.offered[safeId(sessionId)] = now.toISOString();
  savePending(dir, root, data);
}

// ---- What Claude is told ---------------------------------------------------------------------------------
// Kept short (design D4: about 150 tokens at most when something matched).

const draftLine = (d) => `- ${d.text}${d.scope.paths.length ? ` (in ${d.scope.paths.join(', ')})` : ''} [${d.pid}]`;

const HOW_TO_OFFER =
  "Offer once: Approve / Review / Don't do anything (AskUserQuestion, else in text). " +
  'Approve: `nsit pending approve`. Don\'t: `nsit pending discard`. Review: approve-rules skill.';

/** stderr of the Stop hook when it wakes Claude right after capture (design D12). */
export function rewakeMessage(drafts) {
  return [
    `never-say-it-twice noted ${drafts.length} rule(s) the user stated. Not saved; follow them this session only until approved:`,
    ...drafts.map(draftLine),
    HOW_TO_OFFER,
  ].join('\n');
}

/** UserPromptSubmit context when a batch is waiting that this session hasn't been offered yet. */
export function pendingContext(drafts) {
  return [
    `never-say-it-twice: ${drafts.length} captured rule(s) await approval. Not saved; follow them this session only:`,
    ...drafts.map(draftLine),
    `After answering the user. ${HOW_TO_OFFER}`,
  ].join('\n');
}
