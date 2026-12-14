// Checkpoints (design D5, D9, D10, D10b, D11): the PreToolUse and prompt-time logic behind hooks/pretool.sh.
// Every check is scripted against the diff; only push / PR adds a model review of prose rules. Everything
// fails open: no git, no ledger, an error or a timeout means the action goes through untouched.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectRoot } from './git.mjs';
import { loadLedger, ledgerPath, activeRules } from './ledger.mjs';
import { addViolations, localViolationCounts } from './pending.mjs';
import {
  parseDiff, fileAsAdded, patternRules, commandRules, proseRules, editTimeRules, patternViolations,
  commandViolations, editAddedLines, classifyCommand, seedFrom, anchorsFor, violationKey, violationReport,
  testingReport, denyOutput, inScope, isOwnFile, isGeneratedLine, commandDir, commandRuleApplies,
} from './checks.mjs';
import { proseReview } from './review.mjs';
import { hasPathAnchors, checkAnchors, repointFor, repointRule, attachAnchors } from './anchors.mjs';
import { openRepo } from './repo.mjs';
import { addItems, missingLabel, updateItem, projectKey } from './pending.mjs';
import { scanBranches, checkBranches, prSummary, changedRules, PR_SUMMARY_TITLE } from './branches.mjs';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_UNTRACKED_BYTES = 512 * 1024;

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 15_000,
    });
  } catch {
    return null;
  }
}

const DIFF = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-U0'];

/** Git's top level for cwd and the prefix that turns its paths into paths relative to the ledger's root. */
function repoFor(cwd, root) {
  const top = (git(['rev-parse', '--show-toplevel'], cwd) || '').trim();
  if (!top) return null;
  let rel;
  try {
    rel = path.relative(fs.realpathSync(root), fs.realpathSync(top));
  } catch {
    return null;
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // another repository: not ours to check
  return { top, prefix: rel ? rel.split(path.sep).join('/') + '/' : '' };
}

const withPrefix = (prefix, added) => (prefix ? added.map((a) => ({ ...a, file: prefix + a.file })) : added);
const hasHead = (top) => git(['rev-parse', '--verify', '-q', 'HEAD'], top) !== null;

function untrackedAdded(top) {
  const out = [];
  const list = git(['ls-files', '--others', '--exclude-standard', '-z'], top);
  for (const file of (list || '').split('\0').filter(Boolean).slice(0, 500)) {
    try {
      const p = path.join(top, file);
      if (fs.statSync(p).size > MAX_UNTRACKED_BYTES) continue;
      out.push(...fileAsAdded(file, fs.readFileSync(p, 'utf8')));
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}

/** Added lines of the staged changes (what `git commit` will record). */
export function stagedAdded(top) {
  return parseDiff(git([...DIFF, '--cached', hasHead(top) ? 'HEAD' : EMPTY_TREE], top));
}

/** Added lines of every uncommitted change: tracked files against HEAD, plus untracked files. */
export function workingAdded(top, base = null) {
  return [...parseDiff(git([...DIFF, base || (hasHead(top) ? 'HEAD' : EMPTY_TREE)], top)), ...untrackedAdded(top)];
}

/**
 * Where the commits not yet pushed start: the parent of the oldest commit no remote has. For a pull request
 * with nothing left to push, the merge base with the remote's default branch. Null: nothing to check.
 */
export function pushBase(top, { pr = false } = {}) {
  const unpushed = (git(['rev-list', '--topo-order', 'HEAD', '--not', '--remotes'], top) || '').split('\n').filter(Boolean);
  if (unpushed.length) {
    const oldest = unpushed[unpushed.length - 1];
    const parent = git(['rev-parse', '--verify', '-q', `${oldest}^`], top);
    return parent ? parent.trim() : EMPTY_TREE;
  }
  if (!pr) return null;
  const def = (git(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], top) || '').trim() || 'origin/main';
  const mb = git(['merge-base', 'HEAD', def], top);
  const head = git(['rev-parse', 'HEAD'], top);
  return mb && head && mb.trim() !== head.trim() ? mb.trim() : null;
}

// ---- Seed and the shell fast path's cache ---------------------------------------------------------------

/** The file name the shell fast path uses for this project: the root path with every other byte as "_". */
export function fastKey(root) {
  return [...Buffer.from(String(root))].map((b) => (/[A-Za-z0-9]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '_')).join('');
}

const readOr = (p, fallback = null) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return fallback;
  }
};
const mtime = (p) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

/** What starts the app or its tests, from package.json and Makefile, cached until either file changes. */
export function loadSeed(dir, root) {
  const files = ['package.json', 'Makefile'].map((f) => path.join(root, f));
  const stamp = files.map(mtime).join(',');
  const cache = dir ? path.join(dir, 'fast', `${fastKey(root)}.seed.json`) : null;
  if (cache) {
    try {
      const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (c.stamp === stamp) return c.seed;
    } catch {
      /* no cache yet */
    }
  }
  const seed = seedFrom({ packageJson: readOr(files[0]), makefile: readOr(files[1]) });
  if (cache) writeFile(cache, JSON.stringify({ stamp, seed }));
  return seed;
}

function writeFile(p, content) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {
    /* fail open: the fast path just keeps calling Node */
  }
}

// Bash commands that may be a checkpoint. Coarse on purpose: lib/checks.mjs decides precisely. A unit test
// checks every command the classifier calls a checkpoint gets through. Inside the JSON command string, so the
// boundaries are "not a word character" (the string's quotes count).
const PUSH_RE = 'git[^"]*push|gh[^"]*pr';
const COMMIT_RE = 'git[^"]*commit';
const CHECKPOINT_RE = 'git[^"]*commit|(npm|pnpm|yarn|bun)[[:space:]]+(test|t|tst|start|dev|it|run|run-script|exec|dlx|x)([^a-z0-9_-])';
// Runner names as whole words: at the start of the command or after a non-word character.
const RUNNERS_RE =
  '(bunx|npx|deno|pytest|py\\.test|unittest|tox|nox|go|cargo|xcodebuild|xcrun|simctl|simulator|flutter|' +
  'expo|react-native|metro|jest|vitest|mocha|ava|karma|playwright|cypress|detox|maestro|wdio|rspec|rake|rails|' +
  'bundle|make|gradle|gradlew|mvn|mvnw|swift|dotnet|mix|phpunit|ctest|uvicorn|gunicorn|flask|manage\\.py|' +
  'http\\.server|vite|next|nuxt|nuxi|remix|astro|ng|storybook|start-storybook|webpack-dev-server|nodemon|' +
  'ts-node-dev|turbo|nx|sh|bash|zsh|eval)([^a-z0-9_-])';
const IN_COMMAND = '"command" *: *"([^"\\\\]|\\\\.)*';
const IN_COMMAND_AT_WORD = '"command" *: *"(([^"\\\\]|\\\\.)*[^a-z0-9_.-])?';
const ereLiteral = (s) => s.replace(/[.[\]()*+?{}|^$\\]/g, '\\$&');

/** The one ERE hooks/pretool.sh greps a Bash call's input with, or '' when no command can matter. */
export function bashFilter(ledger, seed) {
  const alts = [];
  const checks = patternRules(ledger).length > 0;
  if (checks) alts.push(PUSH_RE, CHECKPOINT_RE);
  else if (proseRules(ledger).length) alts.push(PUSH_RE);
  // Commits and pushes that move or delete files a rule names are worth a stale check (D17).
  if (!checks && hasPathAnchors(ledger)) alts.push(...(alts.includes(PUSH_RE) ? [] : [PUSH_RE]), COMMIT_RE);
  // Any push or PR may share rules other pending branches add too (P10), and a PR gets the rule summary (P5).
  if (activeRules(ledger).length && !alts.includes(PUSH_RE)) alts.push(PUSH_RE);
  const words = [];
  for (const r of commandRules(ledger)) {
    const a = anchorsFor(r.check.pattern);
    if (!a) return '"command"'; // a forbid-command rule with no literal word: every command goes to Node
    words.push(...a);
  }
  if (checks) words.push(...(seed.direct || []));
  for (const w of new Set(words)) if (w && !/["\\\n]/.test(w)) alts.push(ereLiteral(w));
  const parts = [];
  if (alts.length) parts.push(`${IN_COMMAND}(${alts.join('|')})`);
  if (checks) parts.push(`${IN_COMMAND_AT_WORD}${RUNNERS_RE}`);
  return parts.join('|');
}

/**
 * Writes what hooks/pretool.sh needs to skip Node for most tool calls:
 *   <key>.bash   one ERE for Bash calls (see bashFilter); empty when no command can matter
 *   <key>.flags  words: checks (forbid-pattern rules exist), edit (some are checked at edit time),
 *                prose (rules only the push review can check). Written last: the shell's freshness stamp.
 */
export function refreshFastCache(dir, root, ledger, seed) {
  if (!dir) return;
  const flags = [];
  if (patternRules(ledger).length) flags.push('checks');
  if (editTimeRules(ledger).length) flags.push('edit');
  if (proseRules(ledger).length) flags.push('prose');
  if (commandRules(ledger).length) flags.push('cmd');
  if (hasPathAnchors(ledger)) flags.push('anchors');
  const base = path.join(dir, 'fast', fastKey(root));
  const re = bashFilter(ledger, seed);
  writeFile(`${base}.bash`, re ? re + '\n' : '');
  writeFile(`${base}.flags`, (flags.join(' ') || 'none') + '\n');
}

// ---- Counting violations --------------------------------------------------------------------------------

/**
 * The ledger with each rule's `violations` raised by the ones recorded on this machine and not yet written
 * into it (waiting in the batch, or kept local). Escalation and reports use this; it is never saved.
 */
export function withLocalCounts(ledger, dir, root) {
  const counts = localViolationCounts(dir, root);
  for (const r of ledger.rules) r.violations = (r.violations || 0) + (counts.get(r.id) || 0);
  return ledger;
}

/**
 * Counts each violation (same rule, file and line text: once per session) on this machine, in the approval
 * batch (D9, D6). The project's files, the ledger included, are not touched: Approve writes them into the
 * ledger as a `violations` count and a history entry with the date, the checkpoint and where.
 */
export function recordViolations(root, violations, { checkpoint, dir, sessionId, now = new Date() }) {
  const date = now.toISOString().slice(0, 10);
  const entries = violations.map((v) => ({
    ruleId: v.rule.id,
    date,
    checkpoint,
    where: v.command ? 'command' : `${v.file}${v.line ? `:${v.line}` : ''}`,
    key: violationKey(v),
  }));
  return addViolations(dir, root, entries, { sessionId, now });
}

// ---- The hooks ------------------------------------------------------------------------------------------

function context(input, env) {
  const cwd = (input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = env.NSIT_ROOT || projectRoot(cwd);
  if (!fs.existsSync(ledgerPath(root))) return null;
  const dir = env.CLAUDE_PLUGIN_DATA || null;
  let loaded;
  try {
    loaded = loadLedger(root);
  } catch {
    return null; // unreadable, or newer than this plugin (session start says "update the plugin"): fail open
  }
  attachAnchors(loaded, { dir, root }); // from this machine's cache only: no git call here
  const ledger = withLocalCounts(loaded, dir, root);
  const seed = loadSeed(dir, root);
  refreshFastCache(dir, root, ledger, seed);
  return { cwd, root, ledger, dir, seed };
}

function deny(ctx, input, violations, checkpoint) {
  const reason = violationReport(violations, checkpoint); // counts as they were before this one
  recordViolations(ctx.root, violations, { checkpoint, dir: ctx.dir, sessionId: input.session_id });
  refreshFastCache(ctx.dir, ctx.root, withLocalCounts(loadLedger(ctx.root), ctx.dir, ctx.root), ctx.seed);
  return denyOutput(reason);
}

/**
 * PreToolUse on Bash. Returns the hook's stdout: a deny decision, or '' to let the command run.
 * Options: { model } replaces the push review's model call in tests.
 */
export function onBash(input, env = process.env, opts = {}) {
  const command = input && input.tool_input && input.tool_input.command;
  if (typeof command !== 'string' || !command.trim()) return '';
  const ctx = context(input, env);
  if (!ctx) return '';

  // A folder-scoped forbid-command rule (a lesson learned in one package) applies only in its folder.
  let here = '';
  try {
    here = path.relative(fs.realpathSync(ctx.root), fs.realpathSync(ctx.cwd)).split(path.sep).join('/');
  } catch {
    here = '';
  }
  const where = commandDir(command, here.startsWith('..') ? '' : here);
  const cmdV = commandViolations(commandRules(ctx.ledger).filter((r) => commandRuleApplies(r, where)), command);
  if (cmdV.length) return deny(ctx, input, cmdV, 'command');

  const kind = classifyCommand(command, ctx.seed);
  const pushing = kind.push || kind.pr;
  if (!pushing && !kind.commit && !kind.test) return '';
  let branchNote = '';
  if (pushing) {
    let found = {};
    try {
      found = branchCheckpoint(ctx, input, kind, command, env, opts);
    } catch {
      found = {}; // fail open
    }
    if (found.deny) return found.deny;
    branchNote = found.note || '';
  }
  const anchored = (pushing || kind.commit) && hasPathAnchors(ctx.ledger);
  const pattern = patternRules(ctx.ledger);
  const prose = proseRules(ctx.ledger);
  const checks = pattern.length || (pushing && prose.length);
  if (!checks && !anchored) return branchNote ? contextOutput(branchNote) : '';
  const repo = repoFor(ctx.cwd, ctx.root);
  if (!repo) return branchNote ? contextOutput(branchNote) : '';

  let note = '';
  if (anchored) {
    try {
      note = staleAtCheckpoint(ctx, repo, kind, input.session_id);
    } catch {
      note = ''; // fail open
    }
  }
  const verdict = checks ? checkBash(ctx, input, kind, repo, opts, env) : '';
  const notes = [branchNote, note].filter(Boolean).join('\n');
  return verdict || (notes ? contextOutput(notes) : '');
}

// ---- Other pending branches at push / PR (P5, P8, P10) --------------------------------------------------

/** Does a `gh pr create` command already carry the rule summary in its body (or its --body-file)? */
function bodyHasSummary(command, cwd) {
  if (command.includes(PR_SUMMARY_TITLE)) return true;
  const m = /(?:--body-file|-F)[ =]+("([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  const file = m && (m[2] || m[3] || m[4]);
  if (!file || file === '-') return false;
  return readOr(path.resolve(cwd, file), '').includes(PR_SUMMARY_TITLE);
}

/**
 * At a push or PR: only when this branch adds, changes or retires rules. Fetches, compares with every other
 * pending branch (a model judges the similar pairs), and
 *   - blocks on a contradiction until the user picks use theirs / merge / keep both / drop mine;
 *   - notes a duplicate once (it waits in the batch; Approve uses theirs);
 *   - at `gh pr create`, asks once for the rule summary in the PR description.
 * Returns { deny } or { note } or {}.
 */
export function branchCheckpoint(ctx, input, kind, command, env = process.env, opts = {}) {
  if (env.NSIT_NO_BRANCHES) return {};
  const quick = scanBranches(ctx.root, { dir: ctx.dir, env, mineOnly: true });
  if (!quick) return {};
  const mine = quick.mine.changes;
  if (!mine.added.length && !mine.changed.length && !mine.retired.length) return {};
  const notes = [];
  if (changedRules(mine).length) {
    const r = checkBranches(ctx.root, { dir: ctx.dir, env, fetch: true, useModel: true, model: opts.branchModel || opts.model || null });
    if (r.contradictions.length) return { deny: denyOutput(contradictionReport(r.contradictions)) };
    const fresh = r.duplicates.filter((d) => !d.noted);
    for (const d of fresh) updateItem(ctx.dir, ctx.root, d.id, { noted: true });
    if (fresh.length) notes.push(duplicateNote(fresh));
  }
  if (kind.pr && !bodyHasSummary(command, ctx.cwd)) {
    const asked = ctx.dir ? path.join(ctx.dir, 'pr-summary', `${projectKey(ctx.root)}.json`) : null;
    let before = null;
    try {
      before = asked && JSON.parse(fs.readFileSync(asked, 'utf8')).head;
    } catch {
      before = null;
    }
    if (before !== quick.head) {
      const summary = prSummary(ctx.root, { dir: ctx.dir, env });
      if (summary) {
        if (asked) writeFile(asked, JSON.stringify({ head: quick.head }));
        return {
          deny: denyOutput(
            'never-say-it-twice: this branch changes the project\'s agreed rules, and the PR is how the team approves them. ' +
              'Put this section in the PR description (--body), then run `gh pr create` again:\n\n' + summary.trim()
          ),
        };
      }
    }
  }
  return { note: notes.join('\n') };
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** The deny reason for contradictions with other pending branches: both rules and the four choices. */
export function contradictionReport(items) {
  const lines = ['never-say-it-twice blocked this push: a rule this branch adds contradicts one another pending branch adds.'];
  for (const i of items.slice(0, 3)) {
    lines.push(`- yours [${i.mine.id}] "${clip(i.mine.text, 120)}"`, `  vs [${i.theirs.id}] "${clip(i.theirs.text, 120)}" on ${i.branch}${i.reason ? ` (${clip(i.reason, 90)})` : ''}`);
  }
  const id = items[0].id;
  lines.push(
    `Ask the user to choose, commit the rule change, then push again: use theirs \`nsit pending theirs ${id}\` | one wording \`nsit pending merge ${id} --text "…"\` | keep both \`nsit pending both ${id}\` | drop yours \`nsit pending drop ${id}\`. No override.`
  );
  return lines.join('\n');
}

/** The one-time note for duplicates: they wait in the batch, Approve uses theirs. */
export function duplicateNote(items) {
  const lines = items.slice(0, 3).map(
    (i) => `never-say-it-twice: your rule ${i.mine.id} "${clip(i.mine.text, 70)}" ${i.kind === 'same' ? 'is the same as' : 'overlaps'} ${i.theirs.id} on ${i.branch}. It waits in the batch as ${i.id}.`
  );
  lines.push('After this task, offer: use theirs (default: both PRs then add the identical entry) / merge into one wording / keep both / drop mine. `nsit pending approve <id>` uses theirs; `nsit pending merge|both|drop <id>` for the rest. Then commit and push the rule change.');
  return lines.join('\n');
}

/** PreToolUse output that lets the call run and adds a short note for Claude. */
const contextOutput = (text) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });

/**
 * At a commit or push (D17, cheaply): the paths this change renames or deletes. A rule with a path or glob
 * anchor among them that no longer exists becomes a stale item in the batch, with the rename as its repoint.
 * Returns a one-line note for Claude, or ''. Never blocks.
 */
export function staleAtCheckpoint(ctx, repo, kind, sessionId) {
  let range;
  if (kind.push || kind.pr) {
    const base = pushBase(repo.top, { pr: kind.pr });
    if (!base && !kind.commit) return '';
    range = kind.commit ? [base || 'HEAD'] : [base, 'HEAD'];
  } else range = kind.gitAdd || kind.commitAll ? ['HEAD'] : ['--cached', 'HEAD'];
  if (!hasHead(repo.top)) return '';
  const out = git(['-c', 'core.quotePath=false', 'diff', '-M', '--name-status', ...range], repo.top) || '';
  const moved = [];
  const gone = [];
  for (const line of out.split('\n')) {
    const p = line.split('\t');
    if (/^R\d*$/.test(p[0]) && p.length === 3) moved.push([repo.prefix + p[1], repo.prefix + p[2]]);
    else if (p[0] === 'D' && p.length === 2) gone.push(repo.prefix + p[1]);
  }
  if (!moved.length && !gone.length) return '';
  const touched = [...moved.map((m) => m[0]), ...gone];
  const r = openRepo(ctx.root);
  const items = [];
  for (const rule of ctx.ledger.rules) {
    if (rule.status !== 'active' || !Array.isArray(rule.anchors)) continue;
    const anchors = rule.anchors.filter(
      (a) => (a.kind === 'path' && touched.some((f) => f === a.value || f.startsWith(a.value + '/'))) ||
        (a.kind === 'glob' && touched.some((f) => inScope([a.value], f)))
    );
    if (!anchors.length) continue;
    const { missing } = checkAnchors(r, rule, anchors);
    if (!missing.length) continue;
    const map = [];
    for (const a of missing) {
      const m = repointFor(r, a, moved);
      if (!m) {
        map.length = 0;
        break;
      }
      map.push(m);
    }
    const key = `stale:${rule.id}:${missing.map((a) => `${a.kind}=${a.value}`).sort().join('|')}`;
    items.push({
      ruleId: rule.id,
      text: rule.text,
      missing,
      key,
      suggestion: map.length ? { action: 'repoint', map: map.map(({ from, to }) => ({ from, to })), rule: repointRule(rule, map) } : null,
    });
  }
  const added = addItems(ctx.dir, ctx.root, 's', items);
  if (!added.length) return '';
  const what = kind.commit ? 'commit' : 'push';
  return added
    .slice(0, 3)
    .map((i) =>
      `never-say-it-twice: this ${what} leaves rule ${i.ruleId} stale (${missingLabel(i.missing)}). ` +
      `It waits in the approval batch as ${i.id}${i.suggestion ? ` with a repoint to ${i.suggestion.map.map((m) => m.to).join(', ')}` : ''}. ` +
      `After this task, offer it: repoint / rewrite / expire (\`nsit pending approve ${i.id}\` applies the suggestion; approve-rules skill for the rest).`
    )
    .join('\n');
}

/** The scripted checks (and the push review) on a commit, push, PR or test run: a deny decision, or ''. */
function checkBash(ctx, input, kind, repo, opts, env) {
  const pushing = kind.push || kind.pr;
  const pattern = patternRules(ctx.ledger);
  const prose = proseRules(ctx.ledger);
  let added;
  let checkpoint;
  const withWorkingTree = kind.gitAdd || kind.commitAll;
  if (pushing) {
    checkpoint = kind.pr ? 'pr' : 'push';
    const base = pushBase(repo.top, { pr: kind.pr });
    if (!base && !kind.commit) return '';
    if (kind.commit) {
      // `git commit … && git push`: the commit doesn't exist yet, so check what it will add too.
      const from = base || (hasHead(repo.top) ? 'HEAD' : EMPTY_TREE);
      added = withWorkingTree ? workingAdded(repo.top, from) : parseDiff(git([...DIFF, '--cached', from], repo.top));
    } else added = parseDiff(git([...DIFF, base, 'HEAD'], repo.top));
  } else if (kind.commit) {
    checkpoint = 'commit';
    added = withWorkingTree ? workingAdded(repo.top) : stagedAdded(repo.top);
  } else {
    checkpoint = 'test';
    added = workingAdded(repo.top);
  }
  added = withPrefix(repo.prefix, added).filter((a) => !isOwnFile(a.file) && !isGeneratedLine(a));
  if (!added.length) return '';

  const v = patternViolations(pattern, added);
  if (v.length) return deny(ctx, input, v, checkpoint);

  if (pushing) {
    const found = proseReview({ rules: prose, added, dir: ctx.dir, env, model: opts.model });
    if (found.length) return deny(ctx, input, found, checkpoint);
  }
  return '';
}

/** PreToolUse on Edit / Write / MultiEdit: blocks a repeat of a broken rule as it is written (D9 escalation). */
export function onEdit(input, env = process.env) {
  const ti = input && input.tool_input;
  if (!ti || typeof ti.file_path !== 'string') return '';
  const ctx = context(input, env);
  if (!ctx) return '';
  const rules = editTimeRules(ctx.ledger);
  if (!rules.length) return '';
  const abs = path.resolve(ctx.cwd, ti.file_path);
  let rel;
  try {
    rel = path.relative(fs.realpathSync(ctx.root), fs.existsSync(abs) ? fs.realpathSync(abs) : path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)));
  } catch {
    rel = path.relative(ctx.root, abs);
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) return '';
  rel = rel.split(path.sep).join('/');
  if (isOwnFile(rel)) return '';
  const inScopeRules = rules.filter((r) => inScope(r.scope.paths, rel));
  if (!inScopeRules.length) return '';
  const added = editAddedLines(input.tool_name, ti, rel, readOr(abs, ''));
  const v = patternViolations(inScopeRules, added);
  return v.length ? deny(ctx, input, v, 'edit') : '';
}

/** PreToolUse on simulator and browser-preview tools: a local-testing checkpoint on the uncommitted diff (D10b). */
export function onTool(input, env = process.env) {
  const ctx = context(input, env);
  if (!ctx) return '';
  const pattern = patternRules(ctx.ledger);
  if (!pattern.length) return '';
  const repo = repoFor(ctx.cwd, ctx.root);
  if (!repo) return '';
  const v = patternViolations(pattern, withPrefix(repo.prefix, workingAdded(repo.top)));
  return v.length ? deny(ctx, input, v, 'tool') : '';
}

// The user's words that mean "the next step is trying the app" (D10). The shell filter in hooks/prompt.sh
// must let all of these through (a unit test checks it).
export const TESTING_WORDS = [
  /\b(test|try|check) (it|this|that|them|the (app|feature|change|changes|build|fix))\b/i,
  /\b(on|in) (the|a) (simulator|emulator|browser|device|phone)\b/i,
  /\b(feature|it|this|that|everything)('s| is| are) (done|ready|finished|complete)\b/i,
  /\b(i'?ll|i will|let me|going to|gonna|ready to|want to) (test|try|check|run)\b/i,
  /\bready (for|to) (test|testing|try|qa|review)\b/i,
  /\b(run|start|launch|open|spin up) the (app|dev server|server|simulator|emulator|site)\b/i,
  /\bmanual(ly)? test/i,
];

export const isTestingPrompt = (prompt) => {
  const p = String(prompt || '').replace(/[‘’ʼ]/g, "'");
  return TESTING_WORDS.some((re) => re.test(p));
};

/** UserPromptSubmit: when the user is about to test, report broken rules in the uncommitted diff. '' otherwise. */
export function testingPromptReport(input, { root, dir }) {
  if (!input || !isTestingPrompt(input.prompt)) return '';
  if (!fs.existsSync(ledgerPath(root))) return '';
  const ledger = withLocalCounts(loadLedger(root), dir, root);
  const pattern = patternRules(ledger);
  if (!pattern.length) return '';
  const repo = repoFor(input.cwd || root, root);
  if (!repo) return '';
  const v = patternViolations(pattern, withPrefix(repo.prefix, workingAdded(repo.top)));
  if (!v.length) return '';
  const report = testingReport(v);
  recordViolations(root, v, { checkpoint: 'prompt', dir, sessionId: input.session_id });
  refreshFastCache(dir, root, withLocalCounts(loadLedger(root), dir, root), loadSeed(dir, root));
  return report;
}
