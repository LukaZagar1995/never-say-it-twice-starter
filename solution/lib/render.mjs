// Generates the files Claude Code reads natively from the ledger (design D2, D19).
//   - Whole-project rules: one marked block in CLAUDE.md, loaded every session. Kept short (design D4).
//   - Rules for some paths: .claude/rules/never-say-it-twice/*.md with `paths:` frontmatter, which Claude Code
//     loads only when it reads or edits a matching file, so they cost nothing elsewhere.
// Generated files are rewritten whole every time, never appended to, so a replaced rule simply disappears.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { activeRules } from './ledger.mjs';

export const START = '<!-- never-say-it-twice:start -->';
export const END = '<!-- never-say-it-twice:end -->';
export const RULES_DIR_REL = '.claude/rules/never-say-it-twice';
export const PROJECT_RULES_SOFT_CAP = 10;

const GENERATED_NOTE = 'Generated from .claude/never-say-it-twice/ledger.json. Change with /remember or /forget, not by hand.';

/** One line per rule: the rule, a short reason when there is one, and its id for /forget. */
export function ruleLine(rule) {
  const why = rule.why && rule.why.length <= 100 ? ` (why: ${rule.why.replace(/\.$/, '')})` : '';
  const must = rule.strength === 'block' ? ' Hard rule.' : '';
  return `- ${rule.text}${why}${must} [${rule.id}]`;
}

/** Rough token count for budget reporting: about four characters per token. */
export const estimateTokens = (s) => Math.ceil(s.length / 4);

/** Sorted by id, like the ledger: the same rules always render to the same bytes, and two branches' additions
 * land on different lines (design P11a). */
export const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function claudeBlock(rules) {
  if (!rules.length) return '';
  return [START, `<!-- ${GENERATED_NOTE} -->`, '## Agreed project rules', '', ...[...rules].sort(byId).map(ruleLine), END].join('\n');
}

/** Puts the block into CLAUDE.md content: replaces the old block, appends one, or removes it when empty. */
export function applyClaudeBlock(content, block) {
  const s = content.indexOf(START);
  const e = content.indexOf(END);
  if (s !== -1 && e > s) {
    const before = content.slice(0, s).replace(/\n+$/, '');
    const after = content.slice(e + END.length).replace(/^\n+/, '');
    const parts = [before, block, after].filter(Boolean);
    return parts.length ? parts.join('\n\n') + '\n' : '';
  }
  if (!block) return content;
  const trimmed = content.replace(/\n+$/, '');
  return (trimmed ? trimmed + '\n\n' : '') + block + '\n';
}

function slugFor(paths) {
  const base = paths
    .join('-')
    .replace(/\*+/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 50)
    .replace(/-+$/, '');
  const hash = crypto.createHash('sha1').update(paths.join('\n')).digest('hex').slice(0, 6);
  return `${base || 'files'}-${hash}`;
}

/** Groups path-scoped rules by their exact set of paths. Returns [{ file, paths, content }]. */
export function scopedFiles(rules) {
  const groups = new Map();
  for (const r of [...rules].sort(byId)) {
    const key = r.scope.paths.join('\n');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.values()].map((group) => {
    const paths = group[0].scope.paths;
    const content = [
      '---',
      'paths:',
      ...paths.map((p) => `  - ${JSON.stringify(p)}`),
      '---',
      `<!-- ${GENERATED_NOTE} -->`,
      `# Agreed rules for ${paths.join(', ')}`,
      '',
      ...group.map(ruleLine),
      '',
    ].join('\n');
    return { file: `${slugFor(paths)}.md`, paths, content };
  }).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

function writeIfChanged(p, content) {
  if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === content) return false;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return true;
}

/**
 * Regenerates CLAUDE.md's block and the scoped rule files from the ledger.
 * Returns a summary for the one-line report and the token budget (design D4).
 */
export function renderAll(root, ledger) {
  const active = activeRules(ledger);
  const project = active.filter((r) => r.scope.paths.length === 0);
  const scoped = active.filter((r) => r.scope.paths.length > 0);

  const block = claudeBlock(project);
  const claudeMd = path.join(root, 'CLAUDE.md');
  const before = fs.existsSync(claudeMd) ? fs.readFileSync(claudeMd, 'utf8') : '';
  const after = applyClaudeBlock(before, block);
  if (after !== before) {
    if (after === '' && fs.existsSync(claudeMd)) fs.rmSync(claudeMd);
    else if (after !== '') fs.writeFileSync(claudeMd, after);
  }

  const dir = path.join(root, RULES_DIR_REL);
  const files = scopedFiles(scoped);
  const keep = new Set(files.map((f) => f.file));
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.md') && !keep.has(name)) fs.rmSync(path.join(dir, name));
    }
  }
  for (const f of files) writeIfChanged(path.join(dir, f.file), f.content);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);

  return {
    projectRules: project.length,
    scopedRules: scoped.length,
    scopedFiles: files.length,
    alwaysLoadedTokens: estimateTokens(block),
    overSoftCap: project.length > PROJECT_RULES_SOFT_CAP,
  };
}
