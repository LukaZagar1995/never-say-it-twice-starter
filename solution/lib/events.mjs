// Events (design P6): data that changes often lives outside the rule entries, in add-only files, one small file
// per event, in .claude/never-say-it-twice/events/. Two branches never edit the same file, so they never conflict.
// Counts and states are worked out from them when the ledger is loaded:
//   violated   a checkpoint blocked the rule and the user approved writing it down (D9): the rule's count + 1.
//   expired    the rule's agreed end condition was met at session start (D16), or the user chose "expire" in the
//              batch (D17): the rule no longer applies. Its line in the ledger stays as it was.
//   revisited  the user kept a rule whose revisit date came: no more reminder for that date.
// File names: <date>-<rule id>-<event>-<6 hex>.json. The suffix is random, except for events made by the one-time
// conversion of a version 1 ledger: there it is a hash of the content, so two branches converting the same ledger
// add the very same files and git merges them as one.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertClean } from './redact.mjs';

export const EVENTS_REL = '.claude/never-say-it-twice/events';
export const EVENT_KINDS = ['violated', 'expired', 'revisited'];
const NAME = /^(\d{4}-\d{2}-\d{2})-(r[0-9a-f]{4,8})-(violated|expired|revisited)-[0-9a-f]{6}\.json$/;

export const eventsDir = (root) => path.join(root, EVENTS_REL);

/** The event's file name. `stable`: a hash of the content instead of a random suffix (conversion). */
export function eventFileName(e, { stable = false } = {}) {
  const tail = stable
    ? crypto.createHash('sha1').update(JSON.stringify(e)).digest('hex').slice(0, 6)
    : crypto.randomBytes(3).toString('hex');
  return `${e.date}-${e.rule}-${e.event}-${tail}.json`;
}

/** An event as its file holds it: fixed key order, one line. */
export function eventText(e) {
  const ordered = { rule: e.rule, event: e.event, date: e.date };
  for (const k of ['checkpoint', 'where', 'reason', 'outcome']) if (e[k] != null && e[k] !== '') ordered[k] = e[k];
  return JSON.stringify(ordered) + '\n';
}

/** Every event in the folder, oldest first. Unreadable or foreign files are skipped. */
export function readEvents(root) {
  let names;
  try {
    names = fs.readdirSync(eventsDir(root));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names.sort()) {
    const m = NAME.exec(name);
    if (!m) continue;
    try {
      const e = JSON.parse(fs.readFileSync(path.join(eventsDir(root), name), 'utf8'));
      if (e && e.rule === m[2] && e.event === m[3]) out.push({ ...e, date: e.date || m[1], file: name });
    } catch {
      /* a broken event file counts for nothing */
    }
  }
  return out;
}

/** Writes one event file (never overwrites one). Returns its name. Throws on sensitive content. */
export function writeEvent(root, e, { stable = false } = {}) {
  if (!EVENT_KINDS.includes(e.event)) throw new Error(`Unknown event ${e.event}`);
  const text = eventText(e);
  assertClean(text);
  fs.mkdirSync(eventsDir(root), { recursive: true });
  const name = e.file || eventFileName(e, { stable });
  const p = path.join(eventsDir(root), name);
  if (!fs.existsSync(p)) fs.writeFileSync(p, text);
  return name;
}

/**
 * Works out what the events say about each rule, in memory: `violations` (a count), an `expired` status with
 * `expiredBy`, `revisitedOn`, and history entries marked `fromEvent`. None of this is written back into the
 * ledger (lib/ledger.mjs leaves these fields out when it saves).
 */
export function applyEvents(ledger, events) {
  const byRule = new Map();
  for (const e of events) {
    if (!byRule.has(e.rule)) byRule.set(e.rule, []);
    byRule.get(e.rule).push(e);
  }
  for (const rule of ledger.rules) {
    if (rule.violations == null) rule.violations = 0;
    const list = (byRule.get(rule.id) || []).slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    for (const e of list) applyEvent(rule, e);
  }
  return ledger;
}

/** One event on one rule, in memory. */
export function applyEvent(rule, e) {
  rule.history = rule.history || [];
  if (e.event === 'violated') {
    rule.violations = (rule.violations || 0) + 1;
    rule.history.push({ date: e.date, event: 'violated', checkpoint: e.checkpoint || null, where: e.where || null, fromEvent: true });
  } else if (e.event === 'expired') {
    if (rule.expiredBy) return;
    rule.expiredBy = { date: e.date, reason: e.reason || '', storedStatus: rule.status };
    if (rule.status === 'active') rule.status = 'expired';
    rule.history.push({ date: e.date, event: 'expired', ...(e.reason ? { reason: e.reason } : {}), fromEvent: true });
  } else if (e.event === 'revisited') {
    if (!rule.revisitedOn || e.date > rule.revisitedOn) rule.revisitedOn = e.date;
    rule.history.push({ date: e.date, event: 'revisited', outcome: e.outcome || 'kept', fromEvent: true });
  }
}

/** Violation counts per rule id, from the file names alone (fast: no file is opened). */
export function violationCounts(root) {
  const counts = new Map();
  let names = [];
  try {
    names = fs.readdirSync(eventsDir(root));
  } catch {
    return counts;
  }
  for (const n of names) {
    const m = NAME.exec(n);
    if (m && m[3] === 'violated') counts.set(m[2], (counts.get(m[2]) || 0) + 1);
  }
  return counts;
}
