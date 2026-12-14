// Lessons from what went wrong (design D18). Two sources, one path into the rules:
//   1. Process failures: a Bash command fails (PostToolUseFailure) and later a different command for the same
//      job works (PostToolUse): "npm test" fails, "pnpm test" works. The same command failing twice with no fix
//      is offered once as "this keeps failing: want a rule for it?".
//   2. Bugs: a commit typed fix: / bugfix: / hotfix:, a fix/… branch, or a session where the user said "there's
//      a bug" / "this broke" / "regression". After that commit the turn is marked.
// The hooks only record and mark, by script, with no context added and nothing blocked. At the existing Stop
// extraction a background model call (lib/model.mjs: no tools, masked input, NSIT_NESTED) drafts one lesson per
// marked item, which goes through the normal approval batch. Once approved it is an ordinary rule: a
// forbid-command check is blocked by the slice 3 PreToolUse check, a scoped lesson loads with its files.
// State is local, in the plugin's data folder, never committed:
//   failures/<session>.json   this session's failed commands (masked), deleted after a day
//   bugs/<session>.json       the user said something broke in this session
//   lessons/<project>.json    keys already offered (a repeat, a fix commit, a failed/worked pair): offered once
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { maskSensitive } from './redact.mjs';
import { classifyCommand, stripNonCommand, isOwnFile, commandDir } from './checks.mjs';
import { validateCheck } from './ledger.mjs';
import { projectRoot, ticketIn } from './git.mjs';
import { projectKey, markLesson } from './pending.mjs';
import { cleanDrafts } from './capture.mjs';

/** The same command failing this many times with no fix found is offered once as "this keeps failing". */
export const REPEAT_AFTER = 2;
const MAX_ITEMS = 20;
const FAILURE_MAX_AGE_MS = 24 * 3600e3;
const BUG_FLAG_MAX_AGE_MS = 24 * 3600e3;
const MAX_DIFF_CHARS = 6000;

// ---- Reading a command ----------------------------------------------------------------------------------

/** Words with quotes removed. Rough, like the shell; good enough to compare two commands. */
export function tokens(s) {
  return (String(s || '').match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['sudo', 'time', 'env', 'nice', 'nohup', 'exec', 'command']);
const SETUP = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'set', 'source', '.', 'nvm', 'corepack', 'conda', 'workon', 'pyenv', 'rbenv', 'mkdir']);
const base = (t) => String(t || '').replace(/^.*\//, '');

/** The words of one command with leading VAR=value assignments and wrappers (sudo, env, time…) left out. */
function coreTokens(segment) {
  const t = tokens(segment);
  let i = 0;
  while (i < t.length && (ASSIGNMENT.test(t[i]) || WRAPPERS.has(t[i]) || (i > 0 && WRAPPERS.has(t[i - 1]) && t[i].startsWith('-')))) i++;
  return t.slice(i);
}

// Redirections (`2>&1`, `> out.log`, `2>/dev/null`) and pipes into a viewer don't change what a command does.
const REDIRECTS = /\s\d?>&\d\b|\s(?:\d|&)?>>?\s*[^\s;&|]+|\s<\s*[^\s;&|]+/g;
const VIEWER_PIPE = /\|\s*(?:tail|head|tee|less|more|cat|grep|rg|sed|awk|cut|sort|uniq|wc|column)\b[^|;&\n]*/g;

/** The segments of a command line, each without redirections or the pipeline after its first command. */
function segmentsOf(command) {
  return stripNonCommand(command)
    .split(/&&|\|\||;|\n/)
    .map((s) => {
      const parts = ` ${s}`.replace(REDIRECTS, ' ').split(/(?<!\|)\|(?!\|)/);
      return { text: parts[0].trim(), piped: parts.length > 1 };
    })
    .filter((s) => s.text);
}

/**
 * The segment doing the work, and whether its output was piped on (`npm test 2>&1 | tail -40`): the last one
 * that is neither setup (cd, export, git add…) nor a look around (ls, cat, git log…). `git add x && git commit
 * && git log -1` is the commit; `ls && cat package.json; npm test` is the test run.
 */
function mainOf(command) {
  const segments = segmentsOf(command);
  let fallback = null;
  for (let i = segments.length - 1; i >= 0; i--) {
    const t = coreTokens(segments[i].text);
    if (!t.length || SETUP.has(base(t[0])) || (base(t[0]) === 'git' && t.slice(1).find((x) => !x.startsWith('-')) === 'add')) continue;
    const found = { text: segments[i].text.replace(/\s+/g, ' '), piped: segments[i].piped };
    if (!isLookAround(t)) return found;
    fallback = fallback || found;
  }
  return fallback || { text: '', piped: false };
}

/** The segment that does the work: in `cd app && source .venv/bin/activate && pytest -q | tee log`, `pytest -q`. */
export const mainSegment = (command) => mainOf(command).text;

/** The words of the command that does the work. Setup steps (cd, export, source…) and env assignments left out. */
export const mainCommand = (command) => coreTokens(mainSegment(command));

// Programs that do the same job under another name: a swap between them is a lesson (npm → pnpm, python → python3).
const FAMILIES = {
  npm: 'pkg', pnpm: 'pkg', yarn: 'pkg', bun: 'pkg',
  npx: 'pkgx', pnpx: 'pkgx', bunx: 'pkgx',
  python: 'python', python2: 'python', python3: 'python', py: 'python',
  pip: 'pip', pip3: 'pip', node: 'node', nodejs: 'node',
  gradle: 'gradle', gradlew: 'gradle', mvn: 'mvn', mvnw: 'mvn', make: 'make', gmake: 'make',
  docker: 'docker', podman: 'docker',
};

/**
 * What a command does: its tool family and its words that aren't flags. `pnpm run build` → pkg [build],
 * `python3 -m pytest x` → python [-m pytest x]. `after` holds words that follow a flag (maybe its value).
 */
export function jobOf(command) {
  const t = mainCommand(command);
  if (!t.length) return null;
  const prog = base(t[0]);
  let family = FAMILIES[prog] || prog;
  const words = [];
  const after = new Set();
  for (let i = 1; i < t.length; i++) {
    const w = t[i];
    if (family === 'python' && w === '-m' && t[i + 1]) {
      words.push(`-m ${t[++i]}`);
      continue;
    }
    if (w.startsWith('-')) {
      if (!w.includes('=') && t[i + 1] && !t[i + 1].startsWith('-')) after.add(t[i + 1]);
      continue;
    }
    words.push(w);
  }
  if (family === 'pkg' && words.length) {
    if (['run', 'run-script'].includes(words[0])) words.shift();
    else if (['exec', 'dlx', 'x'].includes(words[0])) {
      family = 'pkgx';
      words.shift();
    } else if (['t', 'tst'].includes(words[0])) words[0] = 'test';
    else if (['i', 'add'].includes(words[0])) words[0] = 'install';
  }
  return { family, words, after };
}

/** What a command is for, in a few words, ignoring which tool of a family runs it and its flags: "pkg test". */
export function intentOf(command) {
  const j = jobOf(command);
  return j ? [j.family, ...j.words.slice(0, 2)].join(' ') : '';
}

/** Same family, same words; a word that follows a flag in either command doesn't count (it may be a flag value). */
export function sameJob(a, b) {
  const x = jobOf(a);
  const y = jobOf(b);
  if (!x || !y || x.family !== y.family) return false;
  const skip = new Set([...x.after, ...y.after]);
  const keep = (j) => j.words.filter((w) => !skip.has(w)).join('\0');
  return keep(x) === keep(y);
}

/** The command as text, whitespace collapsed: two runs of "the same command" compare equal. */
export const normCommand = (command) =>
  ` ${stripNonCommand(command)}`
    .replace(VIEWER_PIPE, ' ')
    .replace(REDIRECTS, ' ')
    .replace(/^\s*cd\s+(?:\/|~)[^\s;&|]*\s*(?:&&|;)/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** As kept in local state: masked and clipped. */
const maskedNorm = (command) => maskSensitive(normCommand(command)).slice(0, 300);

// ---- What is not worth a lesson -------------------------------------------------------------------------

// Commands whose failure usually means "nothing found" or a network problem, not a project habit.
const EXPLORATORY = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ls', 'find', 'fd', 'cat', 'less', 'head', 'tail', 'wc', 'which',
  'whereis', 'type', 'test', '[', '[[', 'stat', 'file', 'diff', 'cmp', 'pgrep', 'pkill', 'kill', 'ps', 'lsof', 'echo',
  'printf', 'true', 'false', 'sleep', 'curl', 'wget', 'ping', 'nc', 'ssh', 'scp', 'gh', 'nsit', 'open', 'jq', 'read',
]);
const GIT_EXPLORATORY = new Set(['status', 'diff', 'log', 'show', 'grep', 'rev-parse', 'ls-files', 'branch', 'fetch', 'pull', 'push', 'clone', 'remote', 'describe', 'merge-base', 'cat-file', 'blame', 'stash']);
const NETWORK = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|network (is )?(unreachable|error)|timed? ?out\b|could not resolve host|getaddrinfo|\b50[234]\b|too many requests|rate.?limit/i;
const DENIED = /PreToolUse|hook error|never-say-it-twice blocked|was blocked by a hook/i;
// This machine's own setup, not the project's: no git identity, no signing key, no SSH key. Not for the team ledger.
const MACHINE = /Author identity unknown|Please tell me who you are|gpg failed to sign|Permission denied \(publickey\)|could not read Username/i;
// A fix that only skips a safety step is not a lesson (design D16: no bypass rules).
const BYPASS = /^(--no-verify|-n|--force|-f|--skip[-\w]*|--no-check[-\w]*|--ignore-scripts)$|^(SKIP|HUSKY|CI_SKIP)=/;

/** ls, cat, grep, git log…: looking around, not doing the work. Their failure is not a lesson. */
function isLookAround(t) {
  const prog = base(t[0]);
  if (EXPLORATORY.has(prog)) return true;
  if (prog !== 'git') return false;
  let i = 1;
  while (i < t.length && t[i].startsWith('-')) i += /^(-C|-c)$/.test(t[i]) ? 2 : 1;
  return GIT_EXPLORATORY.has(t[i]);
}

/** Why a failure isn't recorded, or '' when it is worth keeping. */
export function ignoreReason(command, error = '', { interrupt = false } = {}) {
  if (interrupt) return 'interrupted';
  const t = mainCommand(command);
  if (!t.length) return 'no command';
  if (isLookAround(t)) return 'exploratory';
  if (DENIED.test(error)) return 'denied by a hook';
  if (NETWORK.test(error)) return 'network';
  if (MACHINE.test(error)) return 'machine setup';
  return '';
}

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

/** A typo fixed: the same program, one word apart by a letter or two (`--amnd` → `--amend`). */
export function isTypoFix(failed, fixed) {
  const a = mainCommand(failed);
  const b = mainCommand(fixed);
  if (a.length !== b.length || !a.length || a[0] !== b[0]) return false;
  const diff = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x !== y);
  return diff.length === 1 && editDistance(diff[0][0], diff[0][1]) <= 2;
}

/** The fix only adds a safety bypass (--no-verify, --force…). */
export function isBypassFix(failed, fixed) {
  const before = new Set(tokens(normCommand(failed)));
  return tokens(normCommand(fixed)).some((t) => !before.has(t) && BYPASS.test(t));
}

/**
 * Does `fixed` do the same job as `failed`, differently? Same intent, a different command, and neither a typo
 * fix, a plain retry, nor a bypass.
 */
export function isSameJobFixed(failed, fixed) {
  if (normCommand(failed) === normCommand(fixed)) return false;
  return sameJob(failed, fixed) && !isTypoFix(failed, fixed) && !isBypassFix(failed, fixed);
}

/** The first line or two of a tool error that say what went wrong, masked and clipped. */
export function errorLines(error, max = 2) {
  const lines = String(error || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^Exit code \d+$/i.test(l) && !/^>\s/.test(l) && !/^(npm|pnpm) (ERR|error)!?\s*$/i.test(l));
  const telling = lines.filter((l) => /error|err!|not found|cannot|can't|unsupported|denied|invalid|missing|unknown|fail|refus|no such|requires?|only|must|expected/i.test(l));
  return (telling.length ? telling : lines).slice(0, max).map((l) => maskSensitive(l.replace(/\s+/g, ' ')).slice(0, 160)).join(' / ');
}

// ---- Local state ----------------------------------------------------------------------------------------

const safeId = (id) => String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
const failuresPath = (dir, sid) => path.join(dir, 'failures', `${safeId(sid)}.json`);
const bugPath = (dir, sid) => path.join(dir, 'bugs', `${safeId(sid)}.json`);
const offeredPath = (dir, root) => path.join(dir, 'lessons', `${projectKey(root)}.json`);

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}
function writeJson(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function loadFailures(dir, sid) {
  const data = readJson(failuresPath(dir, sid));
  return data && Array.isArray(data.items) ? data : { root: null, items: [] };
}
/**
 * Program names a fix for these failures would start with: the failed program and the rest of its family
 * (npm → npm, pnpm, yarn, bun). hooks/posttool.sh reads them, one per line, so a success that can't pair never
 * starts Node.
 */
export function pairWords(items) {
  const words = new Set();
  for (const i of items) {
    const prog = base(mainCommand(i.norm)[0] || '');
    if (!prog) continue;
    const fam = FAMILIES[prog];
    for (const [p, f] of Object.entries(FAMILIES)) if (fam && f === fam) words.add(p);
    words.add(prog);
  }
  return [...words].filter((w) => /^[A-Za-z0-9._-]+$/.test(w));
}

function saveFailures(dir, sid, data) {
  const p = failuresPath(dir, sid);
  const w = p.replace(/\.json$/, '.words');
  if (!data.items.length) {
    fs.rmSync(p, { force: true });
    fs.rmSync(w, { force: true });
    return;
  }
  writeJson(p, data);
  fs.writeFileSync(w, pairWords(data.items).join('\n') + '\n', { mode: 0o600 });
}

/** Old sessions' failure files go after a day, so the success fast path keeps finding nothing. */
function sweepOld(dir, now) {
  for (const sub of ['failures', 'bugs']) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, sub));
    } catch {
      continue;
    }
    for (const n of names) {
      const p = path.join(dir, sub, n);
      try {
        if (now.getTime() - fs.statSync(p).mtimeMs > FAILURE_MAX_AGE_MS) fs.rmSync(p, { force: true });
      } catch {
        /* gone already */
      }
    }
  }
}

/** Offered once per project: a repeat, a pair, a fix commit. Returns false when the key was offered before. */
export function offerOnce(dir, root, key, now = new Date()) {
  const p = offeredPath(dir, root);
  const data = readJson(p) || {};
  if (data[key]) return false;
  data[key] = now.toISOString().slice(0, 10);
  const entries = Object.entries(data).slice(-500);
  writeJson(p, Object.fromEntries(entries));
  return true;
}

const keyOf = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

// ---- The hooks: record a failure, notice a fix ----------------------------------------------------------

/** The working folder of a command relative to the project root ('' at the root), `cd x &&` included. */
function cwdRel(input, root, command) {
  let rel = '';
  try {
    rel = path.relative(fs.realpathSync(root), fs.realpathSync(input.cwd || root)).split(path.sep).join('/');
  } catch {
    rel = '';
  }
  if (rel.startsWith('..')) rel = '';
  return commandDir(command, rel);
}

/**
 * PostToolUseFailure on Bash. Records the failed command and its error (masked), locally. When the same
 * command fails for the REPEAT_AFTER-th time, marks the turn once: "this keeps failing". Returns nothing to
 * show: this hook never adds context.
 */
export function onFailure(input, { dir, root, now = new Date() }) {
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  if (ignoreReason(command, input.error, { interrupt: input.is_interrupt === true })) return null;
  sweepOld(dir, now);
  const sid = input.session_id;
  const data = loadFailures(dir, sid);
  if (data.root !== root) data.items = [];
  data.root = root;
  const norm = maskedNorm(command);
  let item = data.items.find((i) => i.norm === norm);
  if (!item) {
    item = { cmd: maskSensitive(mainSegment(command) || command).slice(0, 300), norm, intent: intentOf(command), dir: cwdRel(input, root, command), error: errorLines(input.error), count: 0 };
    data.items.push(item);
    data.items = data.items.slice(-MAX_ITEMS);
  }
  item.count++;
  item.at = now.toISOString();
  if (input.error) item.error = errorLines(input.error) || item.error;
  saveFailures(dir, sid, data);
  if (item.count === REPEAT_AFTER && offerOnce(dir, root, `repeat:${keyOf(item.norm)}`, now)) {
    markLesson(dir, sid, { root, lesson: { kind: 'repeat', failed: [item.cmd], error: item.error, count: item.count, dir: item.dir, norm: item.norm } });
    return { kind: 'repeat', item };
  }
  return { kind: 'recorded', item };
}

/**
 * PostToolUse on Bash (the command worked). Two things, both rare and both only marking the turn:
 *   - A failure recorded this session for the same job, run differently: a failed-then-worked pair.
 *     A plain retry that works (flaky) or the code fixed in between just clears the failure.
 *   - A commit that fixes a bug (fix: / bugfix: / hotfix: type, a fix/… branch, or the user said it broke).
 */
export function onSuccess(input, { dir, root, now = new Date(), git = gitIn(input.cwd || root) }) {
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  const sid = input.session_id;
  const out = [];
  const data = loadFailures(dir, sid);
  if (data.items.length && data.root === root) {
    const norm = maskedNorm(command);
    const same = data.items.filter((i) => i.norm === norm);
    const pair = data.items.filter((i) => i.norm !== norm && isSameJobFixed(i.norm, command));
    if (same.length || pair.length) {
      data.items = data.items.filter((i) => !same.includes(i) && !pair.includes(i));
      saveFailures(dir, sid, data);
    }
    if (pair.length) {
      const fixed = maskSensitive(mainSegment(command) || command).slice(0, 300);
      const key = `pair:${keyOf(pair.map((p) => p.norm).sort().join('\n') + '\n=> ' + norm)}`;
      if (offerOnce(dir, root, key, now)) {
        const lesson = { kind: 'pair', failed: pair.map((p) => p.cmd), error: pair.map((p) => p.error).filter(Boolean)[0] || '', count: pair.reduce((n, p) => n + p.count, 0), fixed, dir: pair[0].dir, intent: pair[0].intent };
        markLesson(dir, sid, { root, lesson });
        out.push(lesson);
      }
    }
  }
  if (classifyCommand(command).commit) {
    const fix = fixCommitLesson({ dir, root, sid, now, git });
    if (fix) out.push(fix);
  }
  return out.length ? out : null;
}

// ---- Bug fixes ------------------------------------------------------------------------------------------

export const isFixCommitSubject = (subject) => /^(fix|bugfix|hotfix)(\([^)]*\))?!?:/i.test(String(subject || '').trim());
export const isFixBranch = (branch) => /(^|\/)(fix|bugfix|hotfix)\//i.test(String(branch || ''));

// What the user says when something broke. hooks/prompt.sh's coarse filter must let all of these through.
const BUG_WORDS = [
  /\bthere('s| is| are) (a |some )?bugs?\b/i,
  /\b(a|the|this|that) bug (in|with|where|when)\b/i,
  /\b(this|it|that|something|login|the \w+) (just )?(broke|breaks|is broken|'s broken|got broken)\b/i,
  /\bregression\b/i,
  /\b(stopped|is not|isn't) working (anymore|any more|again)\b/i,
];
export const isBugReport = (prompt) => BUG_WORDS.some((re) => re.test(String(prompt || '').replace(/[‘’ʼ]/g, "'")));

/** The user said something broke in this session: a later commit in it is treated as the fix. */
export function flagBug(dir, sid, root, now = new Date()) {
  if (!safeId(sid)) return;
  writeJson(bugPath(dir, sid), { root, at: now.toISOString() });
}
function hasBugFlag(dir, sid, root, now) {
  const f = readJson(bugPath(dir, sid));
  return Boolean(f && f.root === root && now.getTime() - Date.parse(f.at || 0) < BUG_FLAG_MAX_AGE_MS);
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
}
const gitIn = (cwd) => (args) => runGit(cwd, args);

/** After a commit went through: is HEAD a bug fix? Marks the turn once per commit. Never blocks anything. */
function fixCommitLesson({ dir, root, sid, now, git }) {
  const head = (git(['log', '-1', '--format=%h%x00%ct%x00%s']) || '').trim().split('\0');
  if (head.length < 3) return null;
  const [commit, ct, subject] = head;
  if (now.getTime() / 1000 - Number(ct) > 600) return null; // not a commit just made
  const b = (git(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim();
  const branch = b && b !== 'HEAD' ? b : null;
  const signal = isFixCommitSubject(subject) ? 'commit' : isFixBranch(branch) ? 'branch' : hasBugFlag(dir, sid, root, now) ? 'prompt' : null;
  if (!signal) return null;
  if (!offerOnce(dir, root, `fix:${commit}`, now)) return null;
  const lesson = { kind: 'fix', commit, branch, ticket: ticketIn(branch) || ticketIn(subject), subject: maskSensitive(subject).slice(0, 200), signal };
  markLesson(dir, sid, { root, lesson });
  return lesson;
}

/** Files a commit touched, relative to the project root, without the plugin's own files. */
export function fixFiles(root, commit) {
  const prefix = (runGit(root, ['rev-parse', '--show-prefix']) || '').trim();
  return (runGit(root, ['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', commit]) || '')
    .split('\n')
    .filter(Boolean)
    .filter((f) => !prefix || f.startsWith(prefix))
    .map((f) => f.slice(prefix.length))
    .filter((f) => !isOwnFile(f) && f !== 'CLAUDE.md');
}

/** The fix as a diff, masked and trimmed: what the background model reads. */
export function fixDiff(root, commit, files) {
  if (!files.length) return '';
  const raw = runGit(root, ['-c', 'core.quotePath=false', 'show', '--no-color', '--no-ext-diff', '--format=', '-U3', commit, '--', ...files]) || '';
  const masked = maskSensitive(raw);
  return masked.length > MAX_DIFF_CHARS ? masked.slice(0, MAX_DIFF_CHARS) + '\n…(trimmed)' : masked;
}

const isTestFile = (f) => /(^|\/)(__tests__|tests?|specs?|e2e)\/|\.(test|spec)\.[A-Za-z]+$/.test(f);

/**
 * The narrowest scope that covers what a fix touched: the folders of its source files (`src/auth/**`), or the
 * file itself at the top level. Test files count only when the fix touched nothing else. More than five
 * folders: their common folder, or the whole project.
 */
export function scopeForFiles(files) {
  const src = files.filter((f) => !isTestFile(f));
  const use = src.length ? src : files;
  const dirs = [...new Set(use.map((f) => (f.includes('/') ? `${f.slice(0, f.lastIndexOf('/'))}/**` : f)))].sort();
  if (dirs.length <= 5) return dirs;
  const parts = use.map((f) => f.split('/').slice(0, -1));
  const common = [];
  for (let i = 0; parts.every((p) => p.length > i && p[i] === parts[0][i]); i++) common.push(parts[0][i]);
  return common.length ? [`${common.join('/')}/**`] : [];
}

/** Added and removed lines of a unified diff, for checking a drafted forbid-pattern against the fix. */
export function diffSides(diff) {
  const added = [];
  const removed = [];
  for (const l of String(diff || '').split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added.push(l.slice(1));
    else if (l.startsWith('-')) removed.push(l.slice(1));
  }
  return { added, removed };
}

// ---- Checks the script can vouch for --------------------------------------------------------------------

const ere = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A forbid-command check for a failed-then-worked pair, when the job was done by another program of the same
 * family (npm → pnpm, python → python3): the failed program as a whole word at the start of a command.
 */
export function suggestCommandCheck(failed, fixed) {
  const a = base(mainCommand(failed)[0] || '');
  const b = base(mainCommand(fixed)[0] || '');
  if (!a || a === b) return null;
  const check = { kind: 'forbid-command', pattern: `(^|[;&|(]\\s*)${ere(a)}\\s` };
  return commandCheckHolds(check, [failed], fixed) ? check : null;
}

/** A forbid-command check fits a lesson when it matches every failed command and not the one that worked. */
export function commandCheckHolds(check, failed, fixed) {
  let c;
  try {
    c = validateCheck(check);
  } catch {
    return false;
  }
  if (!c || c.kind !== 'forbid-command') return false;
  const re = new RegExp(c.pattern, c.flags || '');
  return failed.every((f) => re.test(stripNonCommand(f))) && !(fixed && re.test(stripNonCommand(fixed)));
}

/** A forbid-pattern check fits a bug lesson when it matches a line the fix removed and no line it added. */
export function patternCheckHolds(check, diff) {
  let c;
  try {
    c = validateCheck(check);
  } catch {
    return false;
  }
  if (!c || c.kind !== 'forbid-pattern') return false;
  const re = new RegExp(c.pattern, c.flags || '');
  const { added, removed } = diffSides(diff);
  return removed.some((l) => re.test(l)) && !added.some((l) => re.test(l));
}

// ---- The background draft (at Stop) ---------------------------------------------------------------------

export const LESSON_SYSTEM_PROMPT = `You turn something that went wrong in a coding session into one short, lasting lesson for the project's rules.
Reply with one JSON object only, no prose, no code fence: {"text": "<the lesson as an instruction, 25 words at most: what to do (or not do) and the symptom>", "why": "<one short reason, or empty>", "check": null | {"kind":"forbid-command","pattern":"<JavaScript regex>"} | {"kind":"forbid-pattern","pattern":"<JavaScript regex>"}}
Reply {} when nothing lasting can be learned: a typo, a flaky network, a one-off mistake, or a failing test that a code change then fixed.
Write about this project, not about tools in general. Name the exact command, file or function where it helps. Don't invent causes the evidence doesn't show.
Never include secrets, keys, passwords, people's names, emails or other personal data.`;

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const code = (s) => `\`${clip(String(s), 200)}\``;

/** The user message for one marked lesson. Everything in it is masked. */
export function lessonRequest(lesson, { rules = [], recent = [], diff = '', files = [], suggested = null }) {
  const lines = [];
  if (lesson.kind === 'pair') {
    lines.push('What went wrong: a shell command failed, then a different command for the same job worked.');
    lines.push(`Failed (${lesson.count}x): ${lesson.failed.map(code).join(', ')}`);
    if (lesson.error) lines.push(`Error: ${lesson.error}`);
    lines.push(`Worked: ${code(lesson.fixed)}`);
    if (lesson.dir) lines.push(`Run in the folder: ${lesson.dir}`);
    lines.push('Write the lesson like: "This project uses pnpm, not npm: `npm test` fails with <short error>."');
    lines.push(suggested
      ? `Check: use ${JSON.stringify(suggested)} unless a narrower regex fits. It must match the failed command and not the one that worked.`
      : 'Check: a forbid-command regex only if a short one matches the failed command and not the one that worked (for a missing flag, a negative lookahead); else null.');
  } else if (lesson.kind === 'repeat') {
    lines.push(`What went wrong: the same command failed ${lesson.count} times this session and no fix was found yet.`);
    lines.push(`Command: ${code(lesson.failed[0])}`);
    if (lesson.error) lines.push(`Error: ${lesson.error}`);
    lines.push('The user will be asked: "this keeps failing: want a rule for it?". Draft the rule they would keep: what to do or check before running it, from the conversation. If the conversation doesn\'t say, write: "<command> fails here with <short error>; find the cause before running it again." Check: null.');
  } else {
    lines.push(`What went wrong: a bug, fixed by commit ${lesson.commit} "${lesson.subject}"${lesson.branch ? ` on branch ${lesson.branch}` : ''}.`);
    lines.push(`Files the fix touched: ${files.join(', ') || '(none listed)'}`);
    lines.push('The fix (diff, masked, maybe trimmed):', diff || '(empty)');
    lines.push('Write the lesson so the same bug is never written again anywhere in these files: the cause, and what to do instead, stated in general rather than only for the function that was fixed, e.g. "Refresh the access token before retrying a 401". Don\'t restate the diff. Check: a forbid-pattern regex only if a short one matches the buggy line the fix removed and none it added; else null.');
  }
  lines.push('', 'Existing rules (id, text):');
  if (!rules.length) lines.push('(none)');
  for (const r of rules.slice(0, 30)) lines.push(`- ${r.id} ${clip(r.text, 160)}`);
  if (recent.length) {
    lines.push('', 'Recent conversation (may be incomplete):');
    for (const m of recent) lines.push(`${m.role}: ${clip(maskSensitive(m.text), 400)}`);
  }
  return lines.join('\n');
}

/** The JSON object out of the model's answer, or null. */
export function parseLesson(text) {
  if (typeof text !== 'string') return null;
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  try {
    const o = JSON.parse(text.slice(s, e + 1));
    return o && typeof o === 'object' && typeof o.text === 'string' && o.text.trim() ? o : null;
  } catch {
    return null;
  }
}

/** Is this repeat still failing? A later success of the same command cleared it: nothing to offer. */
function stillFailing(dir, sid, lesson) {
  return loadFailures(dir, sid).items.some((i) => i.norm === lesson.norm);
}

/**
 * Drafts for the lessons marked this turn: one background model call each (at most three), cleaned by the
 * same path as captured rules, plus what the script knows for sure: the scope, the role, the reference, and
 * whether a check really matches what failed (and not what worked or the fix). Returns pending-ready drafts.
 */
export function draftLessons(lessons, { root, sid, dir, ledger, pending = [], rules = [], recent = [], model, env }) {
  const items = (lessons || []).slice(0, 6);
  const paired = new Set(items.filter((l) => l.kind === 'pair').flatMap((l) => l.failed));
  const out = [];
  for (const lesson of items) {
    if (out.length >= 3) break;
    if (lesson.kind === 'repeat' && (paired.has(lesson.failed[0]) || !stillFailing(dir, sid, lesson))) continue;
    const key = lesson.kind === 'fix' ? `fix:${lesson.commit}` : `${lesson.kind}:${keyOf((lesson.failed || []).join('\n') + (lesson.fixed || ''))}`;
    if (pending.some((d) => d.key === key) || out.some((d) => d.key === key)) continue;
    let files = [];
    let diff = '';
    let scope = lesson.dir ? [`${lesson.dir}/**`] : [];
    let suggested = null;
    if (lesson.kind === 'fix') {
      files = fixFiles(root, lesson.commit);
      if (!files.length) continue;
      diff = fixDiff(root, lesson.commit, files);
      scope = scopeForFiles(files);
    } else if (lesson.kind === 'pair') suggested = suggestCommandCheck(lesson.failed[0], lesson.fixed);
    const answer = model(lessonRequest(lesson, { rules, recent, diff, files, suggested }), env, { systemPrompt: LESSON_SYSTEM_PROMPT });
    const raw = parseLesson(answer);
    if (!raw) continue;
    let text = String(raw.text).trim().replace(/\s+/g, ' ');
    let check = null;
    if (lesson.kind === 'pair') check = commandCheckHolds(raw.check, lesson.failed, lesson.fixed) ? validateCheck(raw.check) : suggested;
    else if (lesson.kind === 'fix') {
      check = raw.check && patternCheckHolds(raw.check, diff) ? validateCheck(raw.check) : null;
      if (!text.includes(lesson.commit)) text = `${text.replace(/[.\s]+$/, '')}; see fix ${lesson.commit}.`;
    }
    const [clean] = cleanDrafts([{ text, why: raw.why, scope: { paths: scope }, strength: 'remind', check }], { ledger, pending: [...pending, ...out] });
    if (!clean) continue;
    clean.scope = { paths: scope }; // the script's scope, not the model's
    clean.check = check;
    out.push({
      ...clean,
      lesson: lesson.kind === 'pair' ? 'failed-command' : lesson.kind === 'repeat' ? 'keeps-failing' : 'bug-fix',
      role: lesson.kind === 'fix' ? 'bug-fix' : 'failed-command',
      via: 'lesson',
      key,
      // Where it came from, briefly: the lesson's text already says what the error was.
      note: lesson.kind === 'pair'
        ? clip(`${lesson.failed.join(', ')} failed, ${lesson.fixed} worked`, 120)
        : lesson.kind === 'repeat'
          ? clip(`${lesson.failed[0]} failed ${lesson.count}x`, 120)
          : `fix ${lesson.commit}${lesson.branch ? ` on ${lesson.branch}` : ''}`,
      ...(lesson.kind === 'fix' ? { ref: { commit: lesson.commit, branch: lesson.branch || null, ticket: lesson.ticket || null } } : {}),
    });
  }
  return out;
}

// Output that says the command failed, even though the pipeline's last command (`| tail -40`) exited 0.
const FAILED_OUTPUT = /ELIFECYCLE|\bERR_[A-Z_]{3,}|npm (?:ERR!|error) (?:code|Lifecycle|command failed|Missing script)|command not found|Traceback \(most recent call last\)|ModuleNotFoundError|No module named|(?:exit(?:ed with)?|status) code:? [1-9]\d*\b|^error: (?:unknown|unrecognized|unexpected) (?:option|argument|command)/im;

/**
 * A "soft" failure: Claude piped the command into a viewer (`npm test 2>&1 | tail -40`), so the exit status is
 * the viewer's and PostToolUseFailure never fires. When the output says the command failed, it is recorded as
 * a failure; the error is the telling lines of that output.
 */
export function softFailure(command, response) {
  if (!response || !mainOf(command).piped) return ''; // only the command doing the work, piped into a viewer
  const out = [response.stderr, response.stdout].filter((x) => typeof x === 'string').join('\n');
  const m = FAILED_OUTPUT.exec(out);
  if (!m) return '';
  const lines = out.split('\n');
  const at = out.slice(0, m.index).split('\n').length - 1;
  return errorLines(lines.slice(at, at + 4).join('\n')) || 'failed';
}

/** The hook entry for PostToolUse ('ok') and PostToolUseFailure ('fail'). Prints nothing, ever. */
export function onPostTool(input, mode, env = process.env, { now = new Date() } = {}) {
  if (env.NSIT_NESTED) return null;
  const dir = env.CLAUDE_PLUGIN_DATA;
  if (!dir || !input || !input.session_id || input.tool_name !== 'Bash') return null;
  const root = projectRoot(input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd());
  if (mode === 'fail') return onFailure(input, { dir, root, now });
  const soft = softFailure(input.tool_input && input.tool_input.command, input.tool_response);
  return soft ? onFailure({ ...input, error: soft }, { dir, root, now }) : onSuccess(input, { dir, root, now });
}
