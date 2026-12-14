// Rules across parallel branches and pending PRs (design P3, P5, P8, P9, P10).
//   Finding other pending work (P8): every branch not merged into the default branch, local branches (which
//   include other worktrees) and origin/* branches, plus what the default branch gained since this branch left it.
//   Each one's ledger is read at its tip with one `git cat-file --batch`, and compared with its merge-base: the
//   rules it adds, changes or retires. Through git only: `git fetch` at push / PR, local refs at session start,
//   never a GitHub API. Results are cached per branch tip in the plugin's data folder.
//   Duplicates and contradictions (P9): a script picks candidates, rules with overlapping scope and nearly the same
//   wording; a model judges them (same / narrower / contradiction / unrelated) at push / PR only. Rules whose scopes
//   don't overlap are never compared.
//   Fixing it before merge (P10): items in the batch: use theirs (default) / merge into one wording / keep both /
//   drop mine. A contradiction blocks the push until one is chosen.
//   After a merge (P3): rules that came from different branches and now contradict go to the batch as keep A /
//   keep B / merge into one, judged by a model in a background process session start never waits for.
//   The PR summary (P5): what a branch adds, changes or retires, and the notes for other branches.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  LEDGER_REL, LEDGER_VERSION, parseLedgerText, convertV1, storedRule, ruleText, loadLedger, activeRules,
  resolveRuleId, addRule, forgetRule,
} from './ledger.mjs';
import { runGit } from './repo.mjs';
import { projectKey, addItems, loadPending, removeItems } from './pending.mjs';
import { maskSensitive, assertClean } from './redact.mjs';
import { cachedCall } from './model.mjs';

const NESTED_ENV = 'NSIT_NESTED'; // as lib/model.mjs
export const VERDICT_TIMEOUT_MS = 60_000;
export const FETCH_TIMEOUT_MS = 20_000;
const MAX_PAIRS = 12;

// ---- Local state ----------------------------------------------------------------------------------------

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) ?? fallback;
  } catch {
    return fallback;
  }
}
function writeJson(p, value) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {
    /* fail open */
  }
}
const statePath = (dir, kind, root) => path.join(dir, kind, `${projectKey(root)}.json`);

/** Choices made for a pair of rules (P10 "keep both", and notes for the PR summary): local, never committed. */
export function loadDecisions(dir, root) {
  return dir ? readJson(statePath(dir, 'decisions', root), []) : [];
}
export function recordDecision(dir, root, d, now = new Date()) {
  if (!dir) return;
  const list = loadDecisions(dir, root).filter((x) => x.key !== d.key);
  list.push({ ...d, at: now.toISOString() });
  writeJson(statePath(dir, 'decisions', root), list.slice(-300));
}

// ---- Git --------------------------------------------------------------------------------------------------

const git = (root, ...args) => runGit(args, root);

/** The contents of several `<rev>:<path>` blobs with one `git cat-file --batch`. Map spec -> text or null. */
export function readBlobs(root, specs) {
  const out = new Map();
  const want = [...new Set(specs)];
  if (!want.length) return out;
  let buf;
  try {
    buf = execFileSync('git', ['cat-file', '--batch'], {
      cwd: root, input: want.join('\n') + '\n', stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 15_000,
    });
  } catch {
    return out;
  }
  let pos = 0;
  for (const spec of want) {
    const nl = buf.indexOf(10, pos);
    if (nl === -1) break;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(buf.subarray(pos, nl).toString('utf8'));
    pos = nl + 1;
    if (!m) {
      out.set(spec, null); // "<spec> missing": no ledger there
      continue;
    }
    const size = Number(m[2]);
    out.set(spec, m[1] === 'blob' ? buf.subarray(pos, pos + size).toString('utf8') : null);
    pos += size + 1;
  }
  return out;
}

/** `git fetch` from origin, quietly, never asking for a password. False when there is no origin or it failed. */
export function fetchOrigin(root, env = process.env) {
  const remotes = (git(root, 'remote') || '').split('\n');
  if (!remotes.includes('origin') || env.NSIT_NO_FETCH) return false;
  try {
    execFileSync('git', ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin'], {
      cwd: root, stdio: 'ignore', timeout: Number(env.NSIT_FETCH_TIMEOUT_MS) || FETCH_TIMEOUT_MS,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true' },
    });
    return true;
  } catch {
    return false;
  }
}

// ---- What a branch changes -----------------------------------------------------------------------------

/** The rules of a ledger's text, in their stored form, by id. Null when there is none, or it is unreadable or newer. */
export function rulesOfText(text) {
  if (text == null) return null;
  let parsed;
  try {
    parsed = parseLedgerText(text);
  } catch {
    return null;
  }
  if (parsed.version > LEDGER_VERSION) return null;
  const rules = parsed.version < LEDGER_VERSION ? convertV1(parsed).ledger.rules : parsed.rules;
  return new Map(rules.map((r) => [r.id, storedRule(r)]));
}

/** What people decide about a rule: its wording, scope, strength, expiry and check. */
const substance = (r) => JSON.stringify([r.text, r.why || '', (r.scope && r.scope.paths) || [], r.strength || 'remind', r.expiry || null, r.check || null]);
const sig = (r) => crypto.createHash('sha1').update(substance(r)).digest('hex').slice(0, 8);

/** Rules added, changed and retired from `base` to `tip` (Maps from rulesOfText; a missing base is empty). */
export function diffRules(base, tip) {
  const out = { added: [], changed: [], retired: [] };
  if (!tip) return out;
  const b = base || new Map();
  for (const [id, r] of tip) {
    const before = b.get(id);
    if (!before) {
      if (r.status === 'active') out.added.push(r);
    } else if (before.status === 'active' && r.status !== 'active') out.retired.push({ before, after: r });
    else if (r.status === 'active' && substance(r) !== substance(before)) out.changed.push({ before, after: r });
  }
  for (const [id, before] of b) if (!tip.has(id) && before.status === 'active') out.retired.push({ before, after: null });
  return out;
}

export const changedRules = (c) => [...c.added, ...c.changed.map((x) => x.after)];
const hasChanges = (c) => c.added.length + c.changed.length + c.retired.length > 0;

/** The default branch: origin/HEAD's target, else main or master; the remote ref when there is one. */
function defaultBranchOf(refs) {
  const head = refs.sym.get('refs/remotes/origin/HEAD');
  const names = head ? [head.split('/').pop()] : ['main', 'master'];
  for (const n of names) {
    for (const ref of [`refs/remotes/origin/${n}`, `refs/heads/${n}`]) if (refs.sha.has(ref)) return { name: n, ref, tip: refs.sha.get(ref) };
  }
  return null;
}

const shortRef = (ref) => ref.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '');

/** The folder holding `.git` (a folder, or a file in a worktree), found on disk without starting git. */
function topOf(root) {
  let d = path.resolve(root);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

const KEEP_CACHE = 300;

/**
 * Finds the other pending work (P8). Returns null outside git or without a default branch, else
 *   { defaultName, defaultTip, branch, head, prefix,
 *     mine: { mergeBase, changes, base: Map },                 this branch (its working-tree ledger) since it left
 *     sources: [{ name, tip, changes }] }                     the default branch since then, and each other branch
 * Options: dir (cache), fetch (git fetch first: push / PR only), ledger (this branch's rules, already loaded),
 * mineOnly (stop after this branch's own changes when it has none).
 * Usually one git process: `for-each-ref` (which also names the branch HEAD is on). Merge-bases, the list of
 * unmerged branches (keyed by every ref's commit) and ledger blobs (keyed by commit) are cached.
 */
export function scanBranches(root, { dir = null, fetch = false, env = process.env, ledger = null, mineOnly = false } = {}) {
  const top = topOf(root);
  if (!top) return null;
  let prefix;
  try {
    prefix = path.relative(fs.realpathSync(top), fs.realpathSync(root)).split(path.sep).join('/');
  } catch {
    return null;
  }
  prefix = prefix ? prefix + '/' : '';
  if (fetch) fetchOrigin(root, env);
  const out = git(root, 'for-each-ref', '--format=%(objectname)%09%(refname)%09%(symref)%09%(HEAD)', 'refs/heads', 'refs/remotes/origin');
  if (out == null) return null;
  const refs = { sha: new Map(), sym: new Map() };
  let headRef = '';
  for (const line of out.split('\n').filter(Boolean)) {
    const [id, ref, target, star] = line.split('\t');
    if (target) refs.sym.set(ref, target);
    else refs.sha.set(ref, id);
    if (star === '*') headRef = ref;
  }
  for (const [ref, target] of refs.sym) if (refs.sha.has(target)) refs.sha.set(ref, refs.sha.get(target));
  const headSha = headRef ? refs.sha.get(headRef) : (git(root, 'rev-parse', '--verify', '-q', 'HEAD') || '').trim();
  if (!/^[0-9a-f]{40,64}$/.test(headSha || '')) return null;
  const def = defaultBranchOf(refs);
  if (!def) return null;
  const ledgerPath = prefix + LEDGER_REL;
  const branch = headRef.startsWith('refs/heads/') ? headRef.slice(11) : null;

  const cachePath = dir ? statePath(dir, 'branch-scan', root) : null;
  const cache = cachePath ? readJson(cachePath, {}) : {};
  let dirty = false;
  const remember = (k, v) => {
    cache[k] = v;
    dirty = true;
    return v;
  };
  const mergeBase = (a, b) => {
    const key = `mb:${a}:${b}`;
    if (cache[key]) return cache[key];
    const mb = (git(root, 'merge-base', a, b) || '').trim();
    return mb ? remember(key, mb) : null;
  };
  /** Ledger texts at these commits: cached by commit, the rest with one `git cat-file --batch`. */
  const ledgersAt = (commits) => {
    const want = [...new Set(commits.filter(Boolean))].filter((c) => !(`blob:${c}` in cache));
    if (want.length) {
      const blobs = readBlobs(root, want.map((c) => `${c}:${ledgerPath}`));
      for (const c of want) remember(`blob:${c}`, blobs.get(`${c}:${ledgerPath}`) ?? null);
    }
    return (c) => (c ? rulesOfText(cache[`blob:${c}`] ?? null) : null);
  };
  const finish = (result) => {
    if (dirty && cachePath) {
      const keys = Object.keys(cache);
      if (keys.length > KEEP_CACHE) for (const k of keys.slice(0, keys.length - KEEP_CACHE)) delete cache[k];
      writeJson(cachePath, cache);
    }
    return result;
  };

  // This branch: its ledger as it is now (working tree), against where it left the default branch.
  const myBase = mergeBase(headSha, def.tip);
  let read = ledgersAt([myBase]);
  const myBaseRules = (myBase && read(myBase)) || new Map();
  const current = ledger || safeLoad(root);
  const mineNow = current ? new Map(current.rules.map((r) => [r.id, storedRule(r)])) : new Map();
  const result = {
    defaultName: def.name,
    defaultTip: def.tip,
    branch,
    head: headSha,
    prefix,
    mine: { mergeBase: myBase, base: myBaseRules, changes: diffRules(myBaseRules, mineNow) },
    sources: [],
  };
  if (mineOnly && !hasChanges(result.mine.changes)) return finish(result);

  // Other branches: not merged into the default branch, not this branch or its own remote copy. The list only
  // changes when some ref moves, so it is cached under a fingerprint of every ref.
  const fingerprint = `refs:${crypto.createHash('sha1').update(out).digest('hex').slice(0, 16)}`;
  const listed = cache[fingerprint] || remember(fingerprint,
    (git(root, 'for-each-ref', `--no-merged=${def.tip}`, '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes/origin') || '')
      .split('\n').filter(Boolean).map((l) => l.split(' ')));
  const pending = listed.filter(([sha, ref]) =>
    sha !== headSha && ref !== headRef && !(branch && ref === `refs/remotes/origin/${branch}`) &&
    !ref.endsWith('/HEAD') && shortRef(ref).replace(/^origin\//, '') !== def.name);
  const byTip = new Map();
  for (const [sha, ref] of pending) {
    if (!byTip.has(sha)) byTip.set(sha, []);
    byTip.get(sha).push(shortRef(ref));
  }
  const work = [];
  for (const [tip, names] of byTip) {
    const name = names.find((n) => !n.startsWith('origin/')) || names[0];
    const key = `scan:${tip}:${def.tip}`;
    if (cache[key]) work.push({ name, tip, cached: cache[key] });
    else {
      const mb = mergeBase(def.tip, tip);
      if (mb) work.push({ name, tip, mb, key });
    }
  }
  read = ledgersAt([myBase && myBase !== def.tip ? def.tip : null, ...work.flatMap((w) => (w.cached ? [] : [w.mb, w.tip]))]);
  // The default branch since this branch left it: rules merged by others meanwhile.
  if (myBase && myBase !== def.tip) {
    const changes = diffRules(myBaseRules, read(def.tip));
    if (hasChanges(changes)) result.sources.push({ name: def.name, tip: def.tip, changes, isDefault: true });
  }
  for (const w of work) {
    const entry = w.cached || remember(w.key, { changes: diffRules(read(w.mb), read(w.tip)) });
    if (hasChanges(entry.changes)) result.sources.push({ name: w.name, tip: w.tip, changes: entry.changes });
  }
  return finish(result);
}

function safeLoad(root) {
  try {
    return loadLedger(root);
  } catch {
    return null;
  }
}

// ---- Candidates (P9, by script) ----------------------------------------------------------------------------

// Words that carry no topic: filler, and the words of obligation that make "use X" and "never X" opposites.
const FILLER = new Set(('a an the and or of in on at to for with by from as via into onto than then this that these those it its ' +
  'is are be been was were we our you your they their them all any every each some only just also so such too very here there ' +
  'when where which what who how if else otherwise because since while do does did done not no never always use using used ' +
  "dont don't avoid prefer preferred instead rather must should shall may can cannot can't need needs needed keep make sure " +
  'go goes through project projects repo code codebase file files folder folders rule rules new old one ones other same').split(/\s+/));

const fold = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/** The rule's words: lower case, punctuation and backticks dropped, simple plurals folded. */
const rawWords = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[`"'’]/g, '')
    .split(/[^a-z0-9_./@-]+/)
    .map((w) => w.replace(/^[./-]+|[./-]+$/g, ''))
    .filter(Boolean);
export const normalWords = (text) => rawWords(text).map(fold);
/** The words that say what a rule is about (no filler, no "use / never / always"). */
export const topicWords = (text) => new Set(rawWords(text).filter((w) => !FILLER.has(w) && w.length > 1).map(fold));

/** Identical once normalised: the script calls these "same" without asking a model. */
export const sameWording = (a, b) => normalWords(a).join(' ') === normalWords(b).join(' ');

/**
 * Nearly the same wording: the two rules share at least half of the shorter one's topic words. "Use fetch;
 * never axios" and "Use axios for HTTP" share "axios" and "http"; "Use pnpm for installs" and "Always use pnpm,
 * never npm" share "pnpm". The model then tells same, narrower and contradicting pairs from unrelated ones.
 */
export function similarWording(a, b) {
  if (sameWording(a, b)) return true;
  const x = topicWords(a);
  const y = topicWords(b);
  if (!x.size || !y.size) return false;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  const small = Math.min(x.size, y.size);
  return shared >= 1 && shared / small >= 0.5;
}

const GLOB_CHARS = /[*?[{]/;
function staticDir(glob) {
  const g = String(glob).replace(/^\.\//, '');
  const i = g.search(GLOB_CHARS);
  if (i === -1) return g.replace(/\/+$/, '');
  return g.slice(0, g.lastIndexOf('/', i) + 1).replace(/\/+$/, '');
}
const extOf = (glob) => (GLOB_CHARS.test(glob) ? (/\*\.([A-Za-z0-9]+)$/.exec(glob) || [])[1] || null : null);

/** Could two scope globs cover the same file? Conservative: when unsure, yes. */
export function globsOverlap(a, b) {
  const pa = staticDir(a);
  const pb = staticDir(b);
  const nested = !pa || !pb || pa === pb || pa.startsWith(pb + '/') || pb.startsWith(pa + '/');
  if (!nested) return false;
  const ea = extOf(a);
  const eb = extOf(b);
  return !(ea && eb && ea !== eb);
}

/** Whole-project rules overlap everything; scoped ones when some pair of their globs does. */
export function scopesOverlap(a, b) {
  const pa = (a.scope && a.scope.paths) || [];
  const pb = (b.scope && b.scope.paths) || [];
  if (!pa.length || !pb.length) return true;
  return pa.some((x) => pb.some((y) => globsOverlap(x, y)));
}

/** The signature of a rule's substance, as stored in a "merge" decision: the pair stays settled until it changes. */
export const ruleSig = (r) => sig(r);

export const pairKey = (mine, theirs) => `pair:${mine.id}:${theirs.id}:${sig(mine)}:${sig(theirs)}`;

/** Candidate pairs between this branch's rules and another's (P9): overlapping scope and similar wording. */
export function candidatePairs(mineRules, theirRules) {
  const out = [];
  for (const m of mineRules) {
    for (const t of theirRules) {
      if (m.id === t.id && ruleText(m) === ruleText(t)) continue; // already the identical entry ("use theirs")
      if (m.id === t.id) continue; // the same rule edited on both sides: `nsit resolve` shows it at merge time
      if (!scopesOverlap(m, t) || !similarWording(m.text, t.text)) continue;
      const sameScope = JSON.stringify((m.scope && m.scope.paths) || []) === JSON.stringify((t.scope && t.scope.paths) || []);
      out.push({ mine: m, theirs: t, key: pairKey(m, t), verdict: sameWording(m.text, t.text) && sameScope ? 'same' : null });
    }
  }
  return out;
}

// ---- Verdicts (P9, by model, at push / PR only) -------------------------------------------------------------

export const VERDICT_SYSTEM_PROMPT = `You compare pairs of agreed rules from a coding project. In each pair, A and B come from different branches of the same project and both apply to the files named.
For each pair decide one verdict:
- "same": they ask for the same thing, maybe in other words.
- "narrower": one is a narrower or more specific version of the other, and following both is possible.
- "contradiction": following one means breaking the other.
- "unrelated": anything else.
Reply with a JSON array only, no prose, no code fence: [{"pair": <number>, "verdict": "same" | "narrower" | "contradiction" | "unrelated", "reason": "<12 words at most>", "merged": "<for same or narrower: one imperative rule, 25 words at most, that keeps what both say; else empty>"}]
Never include secrets, keys, passwords, people's names, emails or other personal data.`;

const scopeLabel = (r) => ((r.scope && r.scope.paths) || []).join(', ') || 'whole project';

/** The model's request: numbered pairs, masked. */
export function verdictRequest(pairs) {
  const lines = [];
  pairs.forEach((p, i) => {
    lines.push(`Pair ${i + 1}:`);
    for (const [label, r, where] of [['A', p.mine || p.a, p.mineFrom || 'this branch'], ['B', p.theirs || p.b, p.branch || 'another branch']]) {
      lines.push(`${label} (${where}; applies to ${scopeLabel(r)}): ${maskSensitive(r.text)}${r.why ? ` (why: ${maskSensitive(r.why)})` : ''}`);
    }
    lines.push('');
  });
  return lines.join('\n').trim();
}

const VERDICTS = new Set(['same', 'narrower', 'contradiction', 'unrelated']);

/** Index -> { verdict, reason, merged } from the model's answer. Anything unreadable is left out. */
export function parseVerdicts(answer, n) {
  const out = new Map();
  if (typeof answer !== 'string') return out;
  const s = answer.indexOf('[');
  const e = answer.lastIndexOf(']');
  if (s === -1 || e <= s) return out;
  let arr;
  try {
    arr = JSON.parse(answer.slice(s, e + 1));
  } catch {
    return out;
  }
  if (!Array.isArray(arr)) return out;
  for (const v of arr) {
    const i = Number(v && v.pair) - 1;
    if (!(i >= 0 && i < n) || !VERDICTS.has(v.verdict)) continue;
    const merged = maskSensitive(String(v.merged || '').trim().replace(/\s+/g, ' ')).slice(0, 300);
    out.set(i, { verdict: v.verdict, reason: maskSensitive(String(v.reason || '')).slice(0, 120), merged: merged.includes('[removed]') ? '' : merged });
  }
  return out;
}

/**
 * Gives every pair a verdict. Pairs the script already called "same" keep it; the rest go to the model in one
 * call (cached by request), when `useModel`. A pair with no verdict (no model, a failed call) is left out.
 */
export function judgePairs(pairs, { dir = null, env = process.env, model = null, useModel = true } = {}) {
  const ask = pairs.filter((p) => !p.verdict).slice(0, MAX_PAIRS);
  let answers = new Map();
  if (ask.length && useModel && !env[NESTED_ENV]) {
    const timeout = Number(env.NSIT_REVIEW_TIMEOUT_MS) || VERDICT_TIMEOUT_MS;
    const answer = cachedCall(verdictRequest(ask), {
      dir, env, systemPrompt: VERDICT_SYSTEM_PROMPT, timeout, model,
      valid: (a) => parseVerdicts(a, ask.length).size > 0 || String(a).trim() === '[]',
    });
    answers = parseVerdicts(answer, ask.length);
  }
  const judged = [];
  for (const p of pairs) {
    if (p.verdict) judged.push(p);
    else {
      const v = answers.get(ask.indexOf(p));
      if (v) judged.push({ ...p, ...v });
    }
  }
  return judged;
}

// ---- Duplicates and contradictions with other branches (P10) -----------------------------------------------

/** A batch item for a judged pair: everything "use theirs" needs to copy their entry exactly. */
function branchItem(p, scan, source) {
  return {
    kind: p.verdict,
    key: p.key,
    branch: source.name,
    mine: { id: p.mine.id, text: p.mine.text, scope: p.mine.scope },
    theirs: { id: p.theirs.id, text: p.theirs.text, scope: p.theirs.scope },
    theirsLine: ruleText(p.theirs),
    // Rules their entry replaced on their branch, and the base versions of rules mine replaced here.
    theirsAlso: source.changes.retired.filter((r) => r.after && r.after.replacedBy === p.theirs.id).map((r) => ruleText(r.after)),
    restore: scan.mine.changes.retired.filter((r) => r.after && r.after.replacedBy === p.mine.id).map((r) => ruleText(r.before)),
    reason: p.reason || (p.verdict === 'same' ? 'same wording' : ''),
    merged: p.merged || '',
  };
}

/**
 * Compares the rules this branch adds or changes with every other pending branch's (P8, P9, P10). New findings
 * go into the batch (b items). Returns { scan, pairs, contradictions, duplicates }: the b items that hold now.
 * Options: fetch (push / PR), useModel (push / PR; session start uses the script's "same" only), model (tests).
 */
export function checkBranches(root, { dir = null, env = process.env, fetch = false, useModel = false, model = null, ledger = null, now = new Date() } = {}) {
  const none = { scan: null, pairs: [], contradictions: [], duplicates: [] };
  const scan = scanBranches(root, { dir, fetch, env, ledger, mineOnly: true });
  if (!scan) return none;
  const mine = changedRules(scan.mine.changes);
  if (!mine.length && dir) {
    removeItems(dir, root, { keep: (i) => !i.id.startsWith('b') });
    return { ...none, scan };
  }
  const decisions = loadDecisions(dir, root);
  const decided = new Set(decisions.filter((d) => d.choice === 'both').map((d) => d.key));
  // A merged wording settles the pair with that rule of theirs, as long as theirs doesn't change: the other
  // branch is told (PR summary) to take this entry.
  const settled = new Set(decisions.filter((d) => d.choice === 'merge' && d.theirsSig).map((d) => `${d.mine}:${d.theirs}:${d.theirsSig}`));
  const pairs = [];
  const seen = new Set();
  for (const source of scan.sources) {
    for (const p of candidatePairs(mine, changedRules(source.changes))) {
      if (decided.has(p.key) || seen.has(p.key) || settled.has(`${p.mine.id}:${p.theirs.id}:${sig(p.theirs)}`)) continue;
      seen.add(p.key);
      pairs.push({ ...p, branch: source.name, source });
    }
  }
  const judged = judgePairs(pairs, { dir, env, model, useModel });
  const relevant = judged.filter((p) => p.verdict !== 'unrelated');
  if (dir) {
    addItems(dir, root, 'b', relevant.map((p) => branchItem(p, scan, p.source)), { now });
    // Items that no longer hold: the rule changed or left, the pair was decided.
    const live = new Set(pairs.map((p) => p.key));
    const mineIds = new Set(mine.map((r) => r.id));
    removeItems(dir, root, { keep: (i) => !i.id.startsWith('b') || (mineIds.has(i.mine.id) && live.has(i.key) && !decided.has(i.key)) });
  }
  const waiting = dir ? loadPending(dir, root, { now }).branches : relevant.map((p, i) => ({ id: `b${i + 1}`, ...branchItem(p, scan, p.source) }));
  return {
    scan,
    pairs,
    contradictions: waiting.filter((i) => i.kind === 'contradiction'),
    duplicates: waiting.filter((i) => i.kind !== 'contradiction'),
  };
}

const parseLine = (line) => JSON.parse(line);
function putRule(ledger, entry) {
  const i = ledger.rules.findIndex((r) => r.id === entry.id);
  if (i === -1) ledger.rules.push(entry);
  else ledger.rules[i] = entry;
}
function dropRule(ledger, id) {
  const i = ledger.rules.findIndex((r) => r.id === id);
  if (i !== -1) ledger.rules.splice(i, 1);
}

/**
 * Applies a choice to a b item on this branch's ledger (P10). Returns the lines to print. Throws when it can't.
 *   theirs  my entry goes; their entry is copied exactly (same id, origin and bytes), so both PRs make the
 *           identical change and git merges them as one.
 *   merge   my rule takes one wording that keeps both (the drafted one, or `text`); the PR summary tells the
 *           other branch to use this entry.
 *   both    nothing changes; never asked again for this pair.
 *   drop    my entry goes (and what it replaced comes back).
 */
export function applyBranchChoice(ledger, item, choice, { text = null, now = new Date() } = {}) {
  const mine = ledger.rules.find((r) => r.id === item.mine.id);
  if (choice === 'both') return [`Kept both [${item.mine.id}] and [${item.theirs.id}] (${item.branch}); not asked again.`];
  if (!mine) throw new Error(`Rule ${item.mine.id} is no longer in this branch's ledger`);
  if (choice === 'theirs' || choice === 'drop') {
    dropRule(ledger, mine.id);
    for (const line of item.restore || []) putRule(ledger, parseLine(line));
    if (choice === 'drop') return [`🗑  Dropped [${mine.id}] from this branch: ${mine.text}`];
    for (const line of [item.theirsLine, ...(item.theirsAlso || [])]) putRule(ledger, parseLine(line));
    return [`🔁 Using ${item.branch}'s entry [${item.theirs.id}] instead of [${mine.id}]: ${item.theirs.text}. Both branches now add the identical rule, so they merge without a conflict.`];
  }
  if (choice === 'merge') {
    const wording = String(text || item.merged || '').trim().replace(/\s+/g, ' ');
    if (!wording) throw new Error(`No merged wording drafted for ${item.id}: give it with --text "…"`);
    if (wording.length > 300) throw new Error('Keep a rule to one short line (300 characters at most)');
    assertClean(wording);
    const today = now.toISOString().slice(0, 10);
    const theirs = parseLine(item.theirsLine);
    mine.text = wording;
    const a = mine.scope.paths;
    const b = (theirs.scope && theirs.scope.paths) || [];
    mine.scope = { paths: !a.length || !b.length ? [] : [...new Set([...a, ...b])].sort() };
    mine.history.push({ date: today, event: `merged with ${item.theirs.id} from ${item.branch}` });
    return [`🔀 Merged [${mine.id}] with ${item.branch}'s [${item.theirs.id}] into one wording: ${wording}`, `   The PR summary tells ${item.branch} to use this entry.`];
  }
  throw new Error(`Unknown choice ${choice}`);
}

// ---- After a merge (P3) -------------------------------------------------------------------------------------

/** Pairs of active rules that came from different branches and may be the same or contradict. */
export function mergedPairs(ledger) {
  const active = activeRules(ledger);
  const out = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const [a, b] = [active[i], active[j]].sort((x, y) => (x.id < y.id ? -1 : 1));
      const fromA = a.origin && a.origin.branch;
      const fromB = b.origin && b.origin.branch;
      if (fromA && fromB && fromA === fromB) continue;
      if (!scopesOverlap(a, b) || !similarWording(a.text, b.text)) continue;
      out.push({ a, b, mine: a, theirs: b, key: `merged:${a.id}:${b.id}:${sig(a)}:${sig(b)}`, mineFrom: `from ${fromA || 'unknown branch'}`, branch: `from ${fromB || 'unknown branch'}` });
    }
  }
  return out;
}

const JUDGING_MS = 10 * 60e3;

/** Pairs that met in a merge and were never judged on this machine. */
export function unjudgedMergedPairs(root, ledger, dir, now = new Date()) {
  const judged = dir ? readJson(statePath(dir, 'judged', root), {}) : {};
  const kept = new Set(loadDecisions(dir, root).filter((d) => d.choice === 'both').map((d) => d.key));
  return mergedPairs(ledger).filter((p) => {
    const j = judged[p.key];
    if (kept.has(p.key)) return false;
    if (!j) return true;
    return j.verdict === 'judging' && now - Date.parse(j.at) > JUDGING_MS;
  });
}

/** Marks pairs as being judged, so two session starts don't both ask. */
export function markJudging(root, dir, pairs, now = new Date()) {
  if (!dir || !pairs.length) return;
  const p = statePath(dir, 'judged', root);
  const judged = readJson(p, {});
  for (const x of pairs) judged[x.key] = { verdict: 'judging', at: now.toISOString() };
  writeJson(p, judged);
}

/**
 * The background step (hooks/judge.mjs): asks the model about pairs that met in a merge, remembers each verdict,
 * and puts contradictions and repeats into the batch (c items: keep A / keep B / merge into one).
 */
export function judgeMergedPairs(root, dir, { env = process.env, model = null, now = new Date() } = {}) {
  const ledger = loadLedger(root);
  const pairs = mergedPairs(ledger).filter((p) => {
    const j = readJson(statePath(dir, 'judged', root), {})[p.key];
    return !j || j.verdict === 'judging';
  }).slice(0, MAX_PAIRS);
  if (!pairs.length) return [];
  const judged = judgePairs(pairs, { dir, env, model, useModel: true });
  const store = readJson(statePath(dir, 'judged', root), {});
  for (const p of pairs) delete store[p.key]; // unanswered pairs: asked again at a later session start
  for (const p of judged) store[p.key] = { verdict: p.verdict, at: now.toISOString() };
  writeJson(statePath(dir, 'judged', root), store);
  const items = judged
    .filter((p) => p.verdict === 'contradiction' || p.verdict === 'same')
    .map((p) => ({
      kind: p.verdict,
      key: p.key,
      a: { id: p.a.id, text: p.a.text, branch: (p.a.origin && p.a.origin.branch) || null },
      b: { id: p.b.id, text: p.b.text, branch: (p.b.origin && p.b.origin.branch) || null },
      reason: p.reason || '',
      merged: p.merged || '',
    }));
  return addItems(dir, root, 'c', items, { now });
}

/** Starts hooks/judge.mjs detached: session start never waits for a model. */
export function startJudging(root, dir, env = process.env) {
  if (!dir || env[NESTED_ENV] || env.NSIT_NO_MODEL) return;
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'judge.mjs');
  const child = spawn(process.execPath, [script, root, dir], { detached: true, stdio: 'ignore', env });
  child.unref();
}

/**
 * Applies a choice to a c item (two rules that met in a merge). keep <rule id>: the other is retired with the
 * reason. merge: one new rule replaces both (the drafted wording, or `text`). both: nothing changes, never asked
 * again. Returns the lines to print and the rule added, if any.
 */
export function applyMergedChoice(ledger, item, choice, { keep = null, text = null, git = {}, now = new Date() } = {}) {
  if (choice === 'both') return { lines: [`Kept both [${item.a.id}] and [${item.b.id}]; not asked again.`] };
  if (choice === 'keep') {
    if (!keep) throw new Error(`Say which rule to keep: nsit pending keep ${item.id} ${item.a.id} (or ${item.b.id})`);
    const kept = resolveRuleId({ rules: ledger.rules.filter((r) => r.id === item.a.id || r.id === item.b.id) }, keep);
    const other = kept === item.a.id ? item.b.id : item.a.id;
    const rule = forgetRule(ledger, other, { reason: `${item.kind === 'contradiction' ? 'contradicted' : 'repeated'} ${kept} after a merge; the user kept ${kept}`, now });
    return { lines: [`✅ Kept [${kept}]; retired [${other}]: ${rule.text}`] };
  }
  if (choice === 'merge') {
    const wording = String(text || item.merged || '').trim().replace(/\s+/g, ' ');
    if (!wording) throw new Error(`No merged wording drafted for ${item.id}: give it with --text "…"`);
    const a = ledger.rules.find((r) => r.id === item.a.id);
    const b = ledger.rules.find((r) => r.id === item.b.id);
    const paths = !a.scope.paths.length || !b.scope.paths.length ? [] : [...new Set([...a.scope.paths, ...b.scope.paths])];
    const rule = addRule(ledger, { text: wording, why: [a.why, b.why].filter(Boolean).join('; ').slice(0, 200), scope: { paths }, strength: a.strength === 'block' || b.strength === 'block' ? 'block' : 'remind', replaces: [a.id, b.id], via: 'merge' }, { git, now });
    return { lines: [`🔀 Merged [${a.id}] and [${b.id}] into [${rule.id}]: ${rule.text}`], rule };
  }
  throw new Error(`Unknown choice ${choice}`);
}

// ---- The PR summary (P5) -------------------------------------------------------------------------------------

export const PR_SUMMARY_TITLE = 'Project rules (never-say-it-twice)';

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const scopeWords = (r) => ((r.scope && r.scope.paths) || []).length ? `in ${r.scope.paths.join(', ')}` : 'whole project';

/**
 * The PR description section: the rules this branch adds, changes or retires, and the duplicate / contradiction
 * notes for other branches. '' when the branch changes no rule. Local refs only (the push already fetched).
 */
export function prSummary(root, { dir = null, scan = null, env = process.env } = {}) {
  const s = scan || scanBranches(root, { dir, env });
  if (!s) return '';
  const c = s.mine.changes;
  if (!hasChanges(c)) return '';
  const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
  const lines = [`## ${PR_SUMMARY_TITLE}`, '', `This branch adds ${n(c.added.length, 'rule')}, changes ${c.changed.length} and retires ${c.retired.length}. They apply to everyone once it is merged; review them like code.`, ''];
  for (const r of c.added) lines.push(`- **Added** \`${r.id}\` (${scopeWords(r)}): ${r.text}${r.why ? ` _Why: ${clip(r.why, 120)}_` : ''}`);
  for (const { before, after } of c.changed) lines.push(`- **Changed** \`${after.id}\` (${scopeWords(after)}): ${before.text} → ${after.text}`);
  for (const { before, after } of c.retired) {
    const how = !after ? 'removed' : after.status === 'replaced' && after.replacedBy ? `replaced by \`${after.replacedBy}\`` : after.status;
    lines.push(`- **Retired** \`${before.id}\` (${how}): ${before.text}`);
  }
  const notes = [];
  const mineIds = new Set(changedRules(c).map((r) => r.id));
  // The same entry on another branch: "use theirs" was chosen, or both made it.
  for (const src of s.sources) {
    for (const r of changedRules(src.changes)) {
      const m = c.added.find((x) => x.id === r.id);
      if (m && ruleText(m) === ruleText(r)) notes.push(`- \`${r.id}\` is also added by \`${src.name}\` as the identical entry, so the two merge as one rule.`);
    }
  }
  for (const d of loadDecisions(dir, root)) {
    if (!mineIds.has(d.mine)) continue;
    if (d.choice === 'merge') notes.push(`- \`${d.mine}\` merges \`${d.theirs}\` from \`${d.branch}\` into one wording. \`${d.branch}\`: use this branch's entry (\`nsit pending theirs\`) or drop yours.`);
    if (d.choice === 'both') notes.push(`- \`${d.mine}\` and \`${d.theirs}\` (\`${d.branch}\`) overlap; both were kept on purpose.`);
  }
  if (dir) {
    for (const b of loadPending(dir, root).branches) {
      if (!mineIds.has(b.mine.id)) continue;
      notes.push(`- Open: \`${b.mine.id}\` ${b.kind === 'contradiction' ? 'contradicts' : 'overlaps'} \`${b.theirs.id}\` on \`${b.branch}\`${b.reason ? ` (${clip(b.reason, 80)})` : ''}.`);
    }
  }
  if (notes.length) lines.push('', 'Other branches:', ...[...new Set(notes)]);
  return lines.join('\n') + '\n';
}
