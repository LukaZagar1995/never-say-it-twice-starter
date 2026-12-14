// Scripted checks and checkpoint detection (design D5, D9, D10, D10b): the pure parts, no I/O.
//   - parseDiff(): the added lines of a unified diff, with file and line number.
//   - inScope(): does a rule's scope (globs) cover a file.
//   - patternViolations() / commandViolations() / editAddedLines(): run the rules' checks.
//   - classifyCommand(): is a Bash command a commit, a push, a pull request or a local test / app start.
//   - anchorsFor(): literal words a forbid-command regex needs, so the shell fast path can skip Node.
//   - violationReport(): the short reason Claude sees when a checkpoint denies a tool call.
import crypto from 'node:crypto';
import { activeRules, originLabel, LEDGER_REL } from './ledger.mjs';
import { RULES_DIR_REL } from './render.mjs';
import { maskSensitive } from './redact.mjs';

/** From the 2nd violation on (1 already recorded), a forbid-pattern rule is also checked at edit time (D9). */
export const EDIT_TIME_AFTER = 1;
const MAX_LINE = 2000;

// ---- Diffs ----------------------------------------------------------------------------------------------

function unquotePath(p) {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p.replace(/\\([0-7]{3})/g, (_, o) => `\\u00${parseInt(o, 8).toString(16).padStart(2, '0')}`));
  } catch {
    return p.slice(1, -1);
  }
}

/** The added lines of a unified diff (`git diff -U0`): [{ file, line, text }]. Deleted files and context are skipped. */
export function parseDiff(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  let file = null;
  let header = false;
  let line = 0;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      header = true;
      file = null;
      continue;
    }
    if (header) {
      if (raw.startsWith('+++ ')) {
        const p = unquotePath(raw.slice(4).replace(/\t$/, ''));
        file = p === '/dev/null' ? null : p.replace(/^b\//, '');
        continue;
      } else if (raw.startsWith('@@')) header = false;
      else continue;
    }
    if (raw.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      line = m ? Number(m[1]) : 0;
      continue;
    }
    if (!file) continue;
    if (raw.startsWith('+')) out.push({ file, line: line++, text: raw.slice(1, MAX_LINE + 1) });
    else if (raw.startsWith(' ')) line++;
  }
  return out;
}

/** Every line of a new file as added lines. */
export function fileAsAdded(file, content) {
  if (typeof content !== 'string' || content.includes('\0')) return [];
  const lines = content.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map((text, i) => ({ file, line: i + 1, text: text.slice(0, MAX_LINE) }));
}

// ---- Scope ----------------------------------------------------------------------------------------------

const GLOB_CHARS = /[*?[{]/;

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) re += '\\{';
      else {
        re += '(?:' + glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
        i = end;
      }
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** True when a rule with these scope paths applies to the repo-relative file. No paths: the whole project. */
export function inScope(paths, file) {
  if (!paths || !paths.length) return true;
  const f = String(file).replace(/^\.\//, '');
  return paths.some((p) => {
    if (!GLOB_CHARS.test(p)) return f === p || f.startsWith(p.replace(/\/+$/, '') + '/');
    const re = globToRegExp(p.includes('/') ? p : `**/${p}`);
    return re.test(f);
  });
}

/** The plugin's own files hold the rules' text: never checked against the rules. */
export function isOwnFile(file) {
  const ledgerDir = LEDGER_REL.slice(0, LEDGER_REL.lastIndexOf('/') + 1);
  return file.startsWith(ledgerDir) || file.startsWith(RULES_DIR_REL + '/');
}
const GENERATED_RULE_LINE = /^- .*\[r[0-9a-f]{4,8}\]$/;
/** A rule line the plugin generated into a CLAUDE.md block: the rule's own text, never checked against rules. */
export const isGeneratedLine = (a) => /(^|\/)CLAUDE\.md$/.test(a.file) && GENERATED_RULE_LINE.test(String(a.text).trim());

// ---- Running the checks ---------------------------------------------------------------------------------

const regexFor = (check) => {
  try {
    return new RegExp(check.pattern, check.flags || '');
  } catch {
    return null;
  }
};

export const patternRules = (ledger) => activeRules(ledger).filter((r) => r.check && r.check.kind === 'forbid-pattern');
export const commandRules = (ledger) => activeRules(ledger).filter((r) => r.check && r.check.kind === 'forbid-command');
export const proseRules = (ledger) => activeRules(ledger).filter((r) => !r.check);
/** Rules also checked at edit time: hard rules from the start, others once they've been broken (D9). */
export const editTimeRules = (ledger) =>
  patternRules(ledger).filter((r) => r.strength === 'block' || (r.violations || 0) >= EDIT_TIME_AFTER);

/** forbid-pattern violations among added lines: [{ rule, file, line, text }]. */
export function patternViolations(rules, added) {
  const out = [];
  for (const rule of rules) {
    const re = regexFor(rule.check);
    if (!re) continue;
    for (const a of added) {
      if (isOwnFile(a.file) || !inScope(rule.scope.paths, a.file)) continue;
      if (a.file === 'CLAUDE.md' && GENERATED_RULE_LINE.test(a.text.trim())) continue;
      if (re.test(a.text)) out.push({ rule, file: a.file, line: a.line, text: a.text });
    }
  }
  return out;
}

// Text that isn't a command: commit messages, PR titles and bodies, heredoc bodies. Left out of classification
// and of forbid-command checks, so `git commit -m "fix git push"` is not a push.
export function stripNonCommand(cmd) {
  return String(cmd || '')
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$|\))/g, '<<heredoc')
    .replace(/(^|\s)(-[a-zA-Z]*m|--message|--body|--title|-t|-b)(=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g, (all, sp, flag, eq, val, at, str) =>
      // Only for git and gh: `python -m pytest` keeps its module.
      /\b(git|gh)\b/.test(str.slice(0, at)) ? `${sp}${flag} msg` : all
    );
}

/**
 * The folder a command runs in, relative to the project root: the hook's cwd (`rel`, '' at the root) moved by a
 * leading `cd <relative path> &&`. Used to apply a folder-scoped forbid-command rule only in its folder.
 */
export function commandDir(command, rel = '') {
  let dir = rel ? rel.split('/') : [];
  const m = /^\s*(?:cd|pushd)\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/.exec(String(command || ''));
  if (m) {
    const target = m[1].replace(/^["']|["']$/g, '');
    if (target.startsWith('/') || target.startsWith('~') || target.includes('$')) return rel;
    for (const part of target.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') dir.pop();
      else dir.push(part);
    }
  }
  return dir.join('/');
}

/** Does a forbid-command rule apply in this folder? Whole-project rules apply everywhere. */
export const commandRuleApplies = (rule, dir) => !rule.scope.paths.length || inScope(rule.scope.paths, dir ? `${dir}/_` : '_');

const NSIT_COMMAND = /^\s*nsit\s/;

/** forbid-command violations for a Bash command: [{ rule, command }]. `nsit` itself is never blocked. */
export function commandViolations(rules, command) {
  if (NSIT_COMMAND.test(command || '')) return [];
  const cmd = stripNonCommand(command);
  const out = [];
  for (const rule of rules) {
    const re = regexFor(rule.check);
    if (re && re.test(cmd)) out.push({ rule, command: String(command).slice(0, 200) });
  }
  return out;
}

const counts = (lines) => {
  const m = new Map();
  for (const l of lines) m.set(l, (m.get(l) || 0) + 1);
  return m;
};

/**
 * The lines an Edit / Write / MultiEdit adds: lines of the new text not already in the text it replaces.
 * `current` is the file's content now ('' for a new file). Returns [{ file, line, text }].
 */
export function editAddedLines(toolName, toolInput, file, current = '') {
  const pieces = [];
  if (toolName === 'Write') pieces.push({ oldText: current, newText: String(toolInput.content || ''), start: 1 });
  else {
    const edits = toolName === 'MultiEdit' ? toolInput.edits || [] : [toolInput];
    for (const e of edits) {
      const oldText = String(e.old_string || '');
      const idx = oldText ? current.indexOf(oldText) : -1;
      const start = idx > 0 ? current.slice(0, idx).split('\n').length : 1;
      pieces.push({ oldText, newText: String(e.new_string || ''), start });
    }
  }
  const out = [];
  for (const { oldText, newText, start } of pieces) {
    const before = counts(oldText.split('\n'));
    newText.split('\n').forEach((text, i) => {
      const n = before.get(text) || 0;
      if (n > 0) before.set(text, n - 1);
      else out.push({ file, line: start + i, text: text.slice(0, MAX_LINE) });
    });
  }
  return out;
}

// ---- Fast-path anchors ----------------------------------------------------------------------------------

function splitTopLevel(pattern) {
  const parts = [];
  let depth = 0;
  let cls = false;
  let cur = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      cur += c + (pattern[i + 1] || '');
      i++;
      continue;
    }
    if (cls) cls = c !== ']';
    else if (c === '[') cls = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

/** The longest literal run every match of this branch must contain, or null when we can't be sure. */
function branchAnchor(branch) {
  const runs = [];
  let run = '';
  const flush = () => {
    if (run) runs.push(run);
    run = '';
  };
  for (let i = 0; i < branch.length; i++) {
    let c = branch[i];
    let literal = true;
    if (c === '\\') {
      const n = branch[i + 1];
      if (n === undefined) return null;
      i++;
      if (/[xucpPk0-9]/.test(n)) return null;
      if (/[A-Za-z]/.test(n)) literal = false;
      else c = n;
    } else if (c === '[') {
      let j = i + 1;
      if (branch[j] === ']') j++;
      while (j < branch.length && branch[j] !== ']') j += branch[j] === '\\' ? 2 : 1;
      i = j;
      literal = false;
    } else if (c === '(') {
      let depth = 1;
      let j = i + 1;
      for (; j < branch.length && depth; j++) {
        if (branch[j] === '\\') j++;
        else if (branch[j] === '(') depth++;
        else if (branch[j] === ')') depth--;
      }
      i = j - 1;
      literal = false;
    } else if ('.^$)]{}*+?|'.includes(c)) literal = false;
    // A quantifier after this atom.
    const q = branch[i + 1];
    let optional = false;
    let repeated = false;
    if (q === '?' || q === '*') optional = true;
    else if (q === '+') repeated = true;
    else if (q === '{') {
      const m = /^\{(\d*)(,\d*)?\}/.exec(branch.slice(i + 1));
      if (!m) return null;
      if (!m[1] || Number(m[1]) === 0) optional = true;
      else repeated = true;
      i += m[0].length - 1;
    }
    if (q === '?' || q === '*' || q === '+') {
      i++;
      if (branch[i + 1] === '?') i++;
    }
    // The shell greps the command as JSON text: quotes, backslashes and non-ASCII may be escaped there.
    if (literal && (c === '"' || c === '\\' || c.charCodeAt(0) > 126 || c.charCodeAt(0) < 32)) literal = false;
    if (!literal || optional) {
      flush();
      continue;
    }
    run += c.toLowerCase();
    if (repeated) flush();
  }
  flush();
  const best = runs.sort((a, b) => b.length - a.length)[0] || '';
  return best.trim().length >= 2 ? best : null;
}

/**
 * Literal strings a regex needs to match (one per top-level alternative), for the shell's `grep -F` prefilter.
 * Null when we can't tell: then the fast path sends every command to Node for that rule.
 */
export function anchorsFor(pattern) {
  const out = [];
  for (const b of splitTopLevel(String(pattern || ''))) {
    const a = branchAnchor(b);
    if (!a) return null;
    out.push(a);
  }
  return out.length ? out : null;
}

// ---- Checkpoint detection -------------------------------------------------------------------------------

// Script names that start the app or its tests.
const TEST_SCRIPT_NAME = /(^|[:_-])(test|tests|e2e|spec|dev|start|serve|server|ios|android|web|preview|storybook|simulator|emulator)($|[:_-])/i;
const TEST_TARGET = /^(test|tests|check|e2e|spec|run|dev|start|serve|server|ios|android|preview|simulator)$/i;

const RUNNERS = {
  // Always a test run or app start.
  any: new Set([
    'pytest', 'py.test', 'tox', 'nox', 'jest', 'vitest', 'mocha', 'ava', 'karma', 'cypress', 'metro', 'rspec',
    'phpunit', 'ctest', 'uvicorn', 'gunicorn', 'nodemon', 'ts-node-dev', 'webpack-dev-server', 'storybook',
    'start-storybook', 'xcodebuild', 'detox', 'maestro', 'wdio',
  ]),
  // Only with these subcommands.
  sub: {
    playwright: /^test$/,
    vite: /^(dev|serve|preview)$|^$/,
    next: /^(dev|start)$/,
    nuxt: /^(dev|start|preview)$/,
    nuxi: /^(dev|preview)$/,
    remix: /^dev$/,
    astro: /^(dev|preview)$/,
    ng: /^(serve|s|test|t|e2e)$/,
    'react-native': /^(start|run-ios|run-android)$/,
    expo: /^(start|run:ios|run:android|run)$/,
    flutter: /^(run|test|drive)$/,
    go: /^(test|run)$/,
    cargo: /^(test|run|nextest|bench)$/,
    swift: /^(test|run)$/,
    dotnet: /^(test|run|watch)$/,
    mix: /^(test|phx\.server)$/,
    rails: /^(s|server|test|t)$/,
    rake: /^(test|spec)$/,
    gradle: /^(test|check|run|bootRun|connectedAndroidTest|connectedCheck|installDebug)$/,
    gradlew: /^(test|check|run|bootRun|connectedAndroidTest|connectedCheck|installDebug)$/,
    mvn: /^(test|verify|spring-boot:run)$/,
    mvnw: /^(test|verify|spring-boot:run)$/,
    deno: /^(test|task)$/,
    simctl: /^(boot|launch|install|openurl)$/,
  },
};

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PREFIXES = new Set(['sudo', 'time', 'env', 'exec', 'nohup', 'command', 'caffeinate']);
const basename = (t) => t.replace(/^.*\//, '');
const unquote = (t) => t.replace(/^["']+|["']+$/g, '');

function tokensOf(segment) {
  // Quoted words stay whole: `git -c user.name="A B" commit` is a commit.
  const t = (segment.trim().match(/(?:[^\s"']+|"(?:[^"\\]|\\.)*"|'[^']*')+/g) || []).map(unquote).filter(Boolean);
  while (t.length && (ENV_ASSIGN.test(t[0]) || PREFIXES.has(t[0]) || /^-/.test(t[0]))) t.shift();
  return t;
}

const firstArg = (tokens, from) => tokens.slice(from).find((t) => !t.startsWith('-')) || '';

function scriptIsTest(name, seed, depth) {
  if (!name) return false;
  if (TEST_SCRIPT_NAME.test(name)) return true;
  const body = seed && seed.scripts && seed.scripts[name];
  return depth < 2 && typeof body === 'string' && classifyCommand(body, seed, depth + 1).test;
}

function isTestSegment(tokens, seed, depth) {
  if (!tokens.length) return false;
  const name = basename(tokens[0]);
  const sub = tokens[1] || '';
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    if (['test', 't', 'tst', 'start', 'dev', 'it', 'install-test'].includes(sub)) return true;
    if (['run', 'run-script', 'rum', 'urn'].includes(sub)) return scriptIsTest(firstArg(tokens, 2), seed, depth);
    if (['exec', 'dlx', 'x'].includes(sub)) return isTestSegment(tokens.slice(2), seed, depth);
    if (name !== 'npm' && seed && seed.scripts && sub in seed.scripts) return scriptIsTest(sub, seed, depth);
    return false;
  }
  if (name === 'npx' || name === 'bunx') {
    let i = 1;
    while (i < tokens.length && tokens[i].startsWith('-')) i += tokens[i] === '-p' || tokens[i] === '--package' ? 2 : 1;
    return isTestSegment(tokens.slice(i), seed, depth);
  }
  if (name === 'bundle' && sub === 'exec') return isTestSegment(tokens.slice(2), seed, depth);
  if (name === 'xcrun') return isTestSegment(tokens.slice(1), seed, depth);
  if (name === 'open' && tokens.some((t) => /simulator/i.test(t))) return true;
  if (/^python[0-9.]*$/.test(name)) {
    const rest = tokens.slice(1).join(' ');
    return /(^|\s)-m\s+(pytest|unittest|flask|uvicorn|http\.server)\b/.test(rest) || /manage\.py\s+(runserver|test)\b/.test(rest);
  }
  if (name === 'make') {
    const target = firstArg(tokens, 1);
    return TEST_TARGET.test(target) || Boolean(seed && seed.make && seed.make.includes(target));
  }
  if (name === 'turbo' || name === 'nx') return tokens.slice(1).some((t) => TEST_SCRIPT_NAME.test(t));
  if (RUNNERS.any.has(name)) return true;
  const re = RUNNERS.sub[name];
  if (re) return re.test(firstArg(tokens, 1));
  return false;
}

/**
 * Classifies a Bash command for the checkpoints:
 *   { commit, commitAll, gitAdd, push, pr, test }
 * commit: `git commit` (commitAll with -a); gitAdd: a `git add` earlier in the same command; push: `git push`;
 * pr: `gh pr create`; test: a test runner or app start, seeded from package.json scripts and Makefile targets.
 */
export function classifyCommand(command, seed = null, depth = 0) {
  const out = { commit: false, commitAll: false, gitAdd: false, push: false, pr: false, test: false };
  const cmd = stripNonCommand(command);
  for (const segment of cmd.split(/&&|\|\||[;|&\n()`]|\$\(/)) {
    const tokens = tokensOf(segment);
    if (!tokens.length) continue;
    const name = basename(tokens[0]);
    if (['sh', 'bash', 'zsh', 'eval'].includes(name)) {
      const inner = segment.replace(/^\s*\S+(\s+-[a-z]*c)?/, '').replace(/["']/g, ' ');
      const r = classifyCommand(inner, seed, depth + 1);
      for (const k of Object.keys(out)) out[k] = out[k] || r[k];
      continue;
    }
    if (name === 'git') {
      let i = 1;
      while (i < tokens.length && tokens[i].startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(tokens[i]) ? 2 : 1;
      const sub = tokens[i];
      if (sub === 'commit') {
        out.commit = true;
        if (tokens.slice(i + 1).some((t) => t === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(t))) out.commitAll = true;
      } else if (sub === 'push') out.push = true;
      else if (sub === 'add' && !out.commit) out.gitAdd = true;
      continue;
    }
    if (name === 'gh' && tokens[1] === 'pr' && tokens[2] === 'create') {
      out.pr = true;
      continue;
    }
    if (isTestSegment(tokens, seed, depth)) out.test = true;
    else if (seed && Array.isArray(seed.direct)) {
      const s = tokens.join(' ');
      if (seed.direct.some((d) => d && (s === d || s.startsWith(d + ' ')))) out.test = true;
    }
  }
  return out;
}

/** From package.json scripts and Makefile targets: what starts this app or its tests. Pure; checkpoint.mjs caches it. */
export function seedFrom({ packageJson = null, makefile = null } = {}) {
  const scripts = {};
  const direct = [];
  try {
    const pkg = packageJson ? JSON.parse(packageJson) : null;
    for (const [name, body] of Object.entries((pkg && pkg.scripts) || {})) {
      if (typeof body !== 'string') continue;
      scripts[name] = body;
      if (TEST_SCRIPT_NAME.test(name)) {
        // The script's first command, run directly ("node server.js", "expo start").
        const first = body.split(/&&|\|\||;/)[0].trim().split(/\s+/).filter((t) => !ENV_ASSIGN.test(t)).slice(0, 2).join(' ');
        if (first.length >= 4) direct.push(first);
      }
    }
  } catch {
    /* unreadable package.json: no seed */
  }
  // `pnpm serve`, `yarn ios`, `bun e2e`: scripts run by name, for the shell fast path's word list.
  const byName = Object.keys(scripts)
    .filter((n) => /^[A-Za-z0-9:_.-]+$/.test(n) && scriptIsTest(n, { scripts }, 0))
    .flatMap((n) => ['pnpm', 'yarn', 'bun'].map((pm) => `${pm} ${n}`));
  direct.push(...byName);
  const make = [];
  for (const m of String(makefile || '').matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)) {
    if (TEST_SCRIPT_NAME.test(m[1]) || TEST_TARGET.test(m[1])) make.push(m[1]);
  }
  return { scripts, direct: [...new Set(direct)], make };
}

// ---- What Claude is told --------------------------------------------------------------------------------

export const CHECKPOINT_LABELS = {
  commit: 'this commit',
  push: 'this push',
  pr: 'this pull request',
  test: 'this test run / app start',
  tool: 'testing',
  edit: 'this edit',
  command: 'this command',
  prompt: 'testing',
};

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** A short fingerprint for counting a violation once: same rule, same file, same line text. */
export function violationKey(v) {
  return crypto
    .createHash('sha1')
    .update([v.rule.id, v.file || '', (v.text || v.command || '').trim()].join('\n'))
    .digest('hex')
    .slice(0, 12);
}

function groupByRule(violations) {
  const groups = new Map();
  for (const v of violations) {
    if (!groups.has(v.rule.id)) groups.set(v.rule.id, { rule: v.rule, items: [] });
    groups.get(v.rule.id).items.push(v);
  }
  return [...groups.values()];
}

const waysForward = (checkpoint) =>
  `Two ways forward only: ${checkpoint === 'command' ? 'use a command that keeps the rule' : 'fix the code, then retry'}; ` +
  'or, if the user says the rule is wrong, change it first (remember skill with "replaces", or `nsit forget <id>`). ' +
  'No override, no temporary exception.';

function ruleLines(violations, { maxRules = 5, maxPlaces = 3 } = {}) {
  const lines = [];
  for (const { rule, items } of groupByRule(violations).slice(0, maxRules)) {
    const before = rule.violations || 0;
    const meta = [
      rule.why && `why: ${clip(rule.why, 100)}`,
      `from: ${originLabel(rule.origin)}`,
      before ? `broken ${before} time(s) before` : null,
    ].filter(Boolean);
    lines.push(`- [${rule.id}] ${rule.text} (${meta.join('; ')})`);
    for (const v of items.slice(0, maxPlaces)) {
      if (v.command) lines.push(`  command: ${clip(maskSensitive(v.command), 100)}`);
      else lines.push(`  ${v.file}${v.line ? `:${v.line}` : ''}: ${clip(maskSensitive(v.reason || v.text.trim()), 80)}`);
    }
    if (items.length > maxPlaces) lines.push(`  …and ${items.length - maxPlaces} more`);
  }
  return lines;
}

/** permissionDecisionReason for a denied checkpoint (D9). Short: about 60–120 tokens for one rule. */
export function violationReport(violations, checkpoint) {
  const n = new Set(violations.map((v) => v.rule.id)).size;
  return [
    `never-say-it-twice blocked ${CHECKPOINT_LABELS[checkpoint] || checkpoint}: it breaks ${n} project rule(s).`,
    ...ruleLines(violations),
    waysForward(checkpoint),
  ].join('\n');
}

/** additionalContext when the user is about to test (D10): reported, never blocked. */
export function testingReport(violations) {
  const n = new Set(violations.map((v) => v.rule.id)).size;
  return [
    `never-say-it-twice: before testing, the uncommitted changes break ${n} project rule(s). Tell the user and fix this first:`,
    ...ruleLines(violations),
    'If the user says a rule is wrong, change the rule first (remember skill with "replaces", or `nsit forget <id>`).',
  ].join('\n');
}

/** The PreToolUse hook output that denies the tool call and tells Claude why. */
export function denyOutput(reason) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}
