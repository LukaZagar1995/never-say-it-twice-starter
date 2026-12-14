#!/usr/bin/env node
// never-say-it-twice: the project's agreed rules, checked without Claude or the plugin.
// Written by `nsit export-checks` (/export-checks); safe to commit. Needs Node.js 18+ and git, nothing else:
// no dependencies, no network. It reads the committed ledger next to it (ledger.json) at every run, so new rules
// apply without exporting again.
//
//   node .claude/never-say-it-twice/check.mjs            the staged changes (what `git commit` records)
//   node .claude/never-say-it-twice/check.mjs --base <ref>  the changes since the merge base with <ref> (CI, PRs)
//   node .claude/never-say-it-twice/check.mjs --list     which rules this script checks, and which it can't
//
// It runs each active rule that has a `forbid-pattern` check against the *added* lines of files in the rule's
// scope. On a violation it prints the rule, why, and file:line, and exits 1. Otherwise it exits 0. Rules
// without a script check (prose rules, command rules) are only checked when working with Claude.
// To change a rule, change it in the ledger (with Claude: /remember or /forget) and commit the ledger.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const OWN_DIRS = ['.claude/never-say-it-twice/', '.claude/rules/never-say-it-twice/'];
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_LINE = 2000;
const GENERATED_RULE_LINE = /^- .*\[r[0-9a-f]{4,8}\]$/;

// ---- Diffs and scope (kept in step with the plugin's lib/checks.mjs; a unit test compares them) --------------

function unquotePath(p) {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p.replace(/\\([0-7]{3})/g, (_, o) => `\\u00${parseInt(o, 8).toString(16).padStart(2, '0')}`));
  } catch {
    return p.slice(1, -1);
  }
}

/** The added lines of a unified diff (`git diff -U0`): [{ file, line, text }]. */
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

/** True when a rule with these scope paths applies to the file. No paths: the whole project. */
export function inScope(paths, file) {
  if (!paths || !paths.length) return true;
  const f = String(file).replace(/^\.\//, '');
  return paths.some((p) => {
    if (!GLOB_CHARS.test(p)) return f === p || f.startsWith(p.replace(/\/+$/, '') + '/');
    const re = globToRegExp(p.includes('/') ? p : `**/${p}`);
    return re.test(f);
  });
}

export const isOwnFile = (file) => OWN_DIRS.some((d) => file.startsWith(d));

// ---- Rules -------------------------------------------------------------------------------------------------

const regexFor = (check) => {
  try {
    return new RegExp(check.pattern, check.flags || '');
  } catch {
    return null;
  }
};

/** The ledger format this script understands. A newer one is not checked ("update the plugin"). */
export const LEDGER_VERSION = 2;

/** Ids of rules that expired (format 2: an `expired` event file in events/, the rule's line unchanged). */
export function expiredIds(root) {
  try {
    return new Set(
      fs.readdirSync(path.join(root, '.claude', 'never-say-it-twice', 'events'))
        .map((n) => /^\d{4}-\d{2}-\d{2}-(r[0-9a-f]{4,8})-expired-[0-9a-f]{6}\.json$/.exec(n))
        .filter(Boolean)
        .map((m) => m[1])
    );
  } catch {
    return new Set();
  }
}

/** Splits the ledger's active rules into those this script checks and those it can't. */
export function splitRules(ledger, expired = new Set()) {
  const active = (ledger && Array.isArray(ledger.rules) ? ledger.rules : []).filter((r) => r && r.status === 'active' && !expired.has(r.id));
  const checked = [];
  const notCheckable = [];
  for (const r of active) {
    if (r.check && r.check.kind === 'forbid-pattern' && regexFor(r.check)) checked.push(r);
    else notCheckable.push(r);
  }
  return { checked, notCheckable };
}

/** forbid-pattern violations among added lines: [{ rule, file, line, text }]. */
export function violations(rules, added) {
  const out = [];
  for (const rule of rules) {
    const re = regexFor(rule.check);
    const paths = (rule.scope && rule.scope.paths) || [];
    for (const a of added) {
      if (isOwnFile(a.file) || !inScope(paths, a.file)) continue;
      if (a.file === 'CLAUDE.md' && GENERATED_RULE_LINE.test(a.text.trim())) continue;
      if (re.test(a.text)) out.push({ rule, file: a.file, line: a.line, text: a.text });
    }
  }
  return out;
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** The report a person sees in their terminal or CI log. */
export function report(found, what) {
  const byRule = new Map();
  for (const v of found) {
    if (!byRule.has(v.rule.id)) byRule.set(v.rule.id, []);
    byRule.get(v.rule.id).push(v);
  }
  const lines = [`never-say-it-twice: ${byRule.size} agreed rule(s) broken by ${what}.`, ''];
  for (const list of byRule.values()) {
    const r = list[0].rule;
    lines.push(`  [${r.id}] ${r.text}`);
    if (r.why) lines.push(`      why: ${r.why}`);
    for (const v of list.slice(0, 5)) lines.push(`      ${v.file}:${v.line}  ${clip(v.text.trim(), 120)}`);
    if (list.length > 5) lines.push(`      …and ${list.length - 5} more`);
  }
  lines.push(
    '',
    'Fix those lines and try again. If the rule itself is wrong, change it in .claude/never-say-it-twice/ledger.json',
    '(with Claude: /remember or /forget) and commit that change with a reason.'
  );
  return lines.join('\n');
}

// ---- Running -------------------------------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

const DIFF = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--relative', '-U0'];

/** Added lines of the staged changes, or of everything since the merge base with `base`. Paths relative to root. */
export function addedLines(root, { base = null } = {}) {
  if (base) return parseDiff(git([...DIFF, `${base}...HEAD`], root));
  let head = 'HEAD';
  try {
    git(['rev-parse', '--verify', '-q', 'HEAD'], root);
  } catch {
    head = EMPTY_TREE; // the first commit
  }
  return parseDiff(git([...DIFF, '--cached', head], root));
}

function parseArgs(argv) {
  const opts = { base: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base') opts.base = argv[++i] || null;
    else if (argv[i].startsWith('--base=')) opts.base = argv[i].slice(7) || null;
    else if (argv[i] === '--list') opts.list = true;
    else if (argv[i] === '--staged') opts.base = null;
    else if (argv[i] === '--help' || argv[i] === '-h') opts.help = true;
  }
  return opts;
}

/** Runs the check. Returns { code, out, err } so it can be tested without spawning. */
export function run(argv, { root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..') } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) return { code: 0, out: 'Usage: node .claude/never-say-it-twice/check.mjs [--staged | --base <ref> | --list]', err: '' };
  const ledgerFile = path.join(root, '.claude', 'never-say-it-twice', 'ledger.json');
  if (!fs.existsSync(ledgerFile)) return { code: 0, out: '', err: '' };
  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  } catch {
    // Fail open, as the plugin does: a broken ledger never blocks work. Say so.
    return { code: 0, out: '', err: 'never-say-it-twice: the ledger could not be read; rules were not checked.' };
  }
  if ((Number(ledger && ledger.version) || 1) > LEDGER_VERSION) {
    return { code: 0, out: '', err: `never-say-it-twice: the ledger is format ${ledger.version}, newer than this check script; update the plugin and export the checks again. Rules were not checked.` };
  }
  const { checked, notCheckable } = splitRules(ledger, expiredIds(root));
  if (opts.list) {
    const out = [`Checked here (${checked.length}):`];
    for (const r of checked) out.push(`  [${r.id}] ${r.text}  /${r.check.pattern}/${r.check.flags || ''}${r.scope && r.scope.paths.length ? ` in ${r.scope.paths.join(', ')}` : ''}`);
    out.push(`Not checkable without Claude (${notCheckable.length}):`);
    for (const r of notCheckable) out.push(`  [${r.id}] ${r.text}`);
    return { code: 0, out: out.join('\n'), err: '' };
  }
  if (!checked.length) return { code: 0, out: '', err: '' };
  let added;
  try {
    added = addedLines(root, opts);
  } catch (e) {
    if (opts.base) return { code: 2, out: '', err: `never-say-it-twice: could not diff against ${opts.base} (is it fetched?).` };
    return { code: 0, out: '', err: 'never-say-it-twice: not a git repository here; rules were not checked.' };
  }
  const found = violations(checked, added);
  if (!found.length) return { code: 0, out: '', err: '' };
  return { code: 1, out: '', err: report(found, opts.base ? `the changes since ${opts.base}` : 'this commit') };
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const { code, out, err } = run(process.argv.slice(2));
  if (out) process.stdout.write(out + '\n');
  if (err) process.stderr.write(err + '\n');
  process.exitCode = code;
}
