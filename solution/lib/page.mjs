// The visual `/rules` page (design D14): one self-contained HTML file, written to the plugin's data folder (or the
// OS temp folder), never into the project. Diagrams first, text second.
//   - No network at all: inline CSS, inline SVG and one small inline script. A Content-Security-Policy of
//     default-src 'none' makes the browser refuse any fetch, even one a rule's text might smuggle in.
//   - Rule text is data: every string is masked (redact.mjs) and HTML-escaped before it reaches the page, and the
//     colon of any "scheme:" is escaped too, so the file never holds a literal web address.
// Built only when the user asks (`/rules --open`, `nsit rules-page`): nothing here runs on the hot path (D4).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { activeRules, originLabel, cleanSessionId } from './ledger.mjs';
import { claudeBlock, estimateTokens } from './render.mjs';
import { maskSensitive } from './redact.mjs';
import { projectKey, missingLabel } from './pending.mjs';

/** D4: what the plugin may add at session start. The always-loaded CLAUDE.md block counts against it. */
export const SESSION_START_BUDGET = 300;

// ---- Escaping ---------------------------------------------------------------------------------------------

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', ':': '&#58;', '`': '&#96;' };

/** Masks secrets and personal data, then escapes for HTML text and attribute values (SVG included). */
export function esc(value) {
  return maskSensitive(String(value == null ? '' : value)).replace(/[&<>"':`]/g, (c) => ENTITIES[c]);
}

const clip = (s, n) => {
  const t = maskSensitive(String(s || ''));
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const safeAttr = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '');

// ---- The model --------------------------------------------------------------------------------------------

export const STATES = {
  active: { label: 'Active', icon: '●', cls: 'st-active' },
  'revisit-due': { label: 'Revisit due', icon: '◷', cls: 'st-revisit' },
  stale: { label: 'Stale', icon: '⚠', cls: 'st-stale' },
  expired: { label: 'Expired', icon: '⏹', cls: 'st-ended' },
  replaced: { label: 'Replaced', icon: '↪', cls: 'st-ended' },
  retired: { label: 'Retired', icon: '✕', cls: 'st-ended' },
};
const LIVE = new Set(['active', 'revisit-due', 'stale']);

export const ROLE_LABELS = {
  user: 'You (the user)',
  claude: 'Claude',
  'failed-command': 'A failed command',
  'bug-fix': 'A bug fix',
  review: 'A review',
};

/** A rule's lifecycle state: its ledger status, or for an active rule stale / revisit due when the batch says so. */
export function ruleState(rule, { stale = [], revisits = [], today = new Date().toISOString().slice(0, 10) } = {}) {
  if (rule.status !== 'active') return STATES[rule.status] ? rule.status : 'retired';
  if (stale.some((s) => s.ruleId === rule.id)) return 'stale';
  if (revisits.some((d) => d.ruleId === rule.id)) return 'revisit-due';
  if (rule.expiry && rule.expiry.kind === 'revisit' && rule.expiry.date <= today) return 'revisit-due';
  return 'active';
}

const scopeKey = (r) => (r.scope && r.scope.paths && r.scope.paths.length ? r.scope.paths.join(', ') : '');

function enforcement(rule) {
  if (rule.check && rule.check.kind === 'forbid-pattern') return 'pattern';
  if (rule.check && rule.check.kind === 'forbid-command') return 'command';
  return 'prose';
}

/** Everything the page shows, computed once. Pure: no I/O. */
export function pageModel(ledger, { local = new Map(), pending = {}, now = new Date() } = {}) {
  const today = now.toISOString().slice(0, 10);
  const stale = pending.stale || [];
  const revisits = pending.revisits || [];
  const rules = (ledger.rules || []).map((r) => {
    const here = local.get(r.id) || 0;
    return {
      rule: r,
      state: ruleState(r, { stale, revisits, today }),
      ledgerViolations: r.violations || 0,
      localViolations: here,
      violations: (r.violations || 0) + here,
      enforcement: enforcement(r),
      session: cleanSessionId(r.origin && r.origin.session),
      staleItem: stale.find((s) => s.ruleId === r.id) || null,
    };
  });
  const live = rules.filter((m) => LIVE.has(m.state));
  // Diagram order: whole project first, then each folder; within a scope by where the rule came from.
  live.sort((a, b) => {
    const sa = scopeKey(a.rule);
    const sb = scopeKey(b.rule);
    if (sa !== sb) return sa === '' ? -1 : sb === '' ? 1 : sa.localeCompare(sb);
    return String(a.rule.origin && a.rule.origin.role).localeCompare(String(b.rule.origin && b.rule.origin.role)) || a.rule.id.localeCompare(b.rule.id);
  });
  const active = activeRules(ledger);
  const project = active.filter((r) => !r.scope.paths.length);
  const counts = Object.fromEntries(Object.keys(STATES).map((k) => [k, rules.filter((m) => m.state === k).length]));
  return {
    today,
    rules,
    live,
    counts,
    alwaysLoaded: project.length,
    scoped: active.length - project.length,
    tokens: estimateTokens(claudeBlock(project)),
    budget: SESSION_START_BUDGET,
    hard: live.filter((m) => m.rule.strength === 'block').length,
    checked: live.filter((m) => m.enforcement !== 'prose').length,
    violations: rules.reduce((n, m) => n + m.violations, 0),
    localViolations: rules.reduce((n, m) => n + m.localViolations, 0),
  };
}

// ---- Pieces -----------------------------------------------------------------------------------------------

const stateChip = (state) => {
  const s = STATES[state];
  return `<span class="chip ${s.cls}"><span class="ico" aria-hidden="true">${s.icon}</span>${s.label}</span>`;
};

function checkText(c) {
  if (!c) return null;
  const re = `/${c.pattern}/${c.flags || ''}`;
  return c.kind === 'forbid-pattern' ? `added lines must not match ${re}` : `Bash commands must not match ${re}`;
}

function expiryText(e) {
  if (!e) return null;
  switch (e.kind) {
    case 'revisit': return `revisit on ${e.date}`;
    case 'branch-merged': return `until ${e.branch} is merged`;
    case 'path-exists': return `until ${e.path} exists`;
    case 'path-gone': return `until ${e.path} is gone`;
    case 'dependency': return `until ${e.package} ${e.condition || 'changes'}`;
    default: return e.kind;
  }
}

function enforcementText(m) {
  const hard = m.rule.strength === 'block';
  if (m.enforcement === 'pattern') return hard ? 'Hard rule: blocked at edit time, commit, push and test runs' : 'Script check at commit, push and test runs; at edit time once broken';
  if (m.enforcement === 'command') return 'Script check on every Bash command Claude runs';
  return hard ? 'Hard rule, prose: reviewed by a model at push / PR' : 'Prose rule: reviewed by a model at push / PR';
}

function tiles(model) {
  const pct = Math.min(100, Math.round((model.tokens / model.budget) * 100));
  const over = model.tokens > model.budget;
  const attention = model.counts.stale + model.counts['revisit-due'];
  const tile = (value, label, sub = '') =>
    `<div class="tile"><div class="value">${value}</div><div class="label">${label}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
  return `<section class="tiles" aria-label="Summary">
${tile(model.live.length, 'Rules in force', `${model.alwaysLoaded} always loaded · ${model.scoped} with their files`)}
${tile(model.checked, 'Checked by script', `${model.hard} hard rule${model.hard === 1 ? '' : 's'}`)}
${tile(model.violations, 'Times broken', model.localViolations ? `${model.localViolations} on this machine only` : 'all in the ledger')}
${tile(attention, 'Need a look', `${model.counts.stale} stale · ${model.counts['revisit-due']} revisit due`)}
<div class="tile budget${over ? ' over' : ''}"><div class="value">~${model.tokens}<span class="of"> / ${model.budget}</span></div>
<div class="label">Always-loaded tokens</div>
<div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${model.budget}" aria-valuenow="${model.tokens}" aria-label="Always-loaded tokens against the session-start budget"><span style="width:${pct}%"></span></div>
<div class="sub">${over ? 'Over the session-start budget: narrow some rules to their folders' : 'Session-start budget (D4)'}</div></div>
</section>`;
}

/** Origin → rule → where it applies. Each rule node links to its full history below. */
function diagram(model) {
  const rows = model.live;
  if (!rows.length) return '<p class="empty">No rules in force yet. Use /remember to add one.</p>';
  const ROW = 50;
  const TOP = 34;
  const W = 1080;
  const left = { x: 0, w: 190 };
  const mid = { x: 270, w: 520 };
  const right = { x: 870, w: 210 };
  const H = TOP + rows.length * ROW + 6;
  const yOf = (i) => TOP + i * ROW + ROW / 2;

  // Where it applies: one node per scope, spanning its (contiguous) rules.
  const scopes = [];
  rows.forEach((m, i) => {
    const key = scopeKey(m.rule);
    const last = scopes[scopes.length - 1];
    if (last && last.key === key) last.end = i;
    else scopes.push({ key, start: i, end: i });
  });
  // Where it came from: one node per role, placed at its rules' mean height, pushed apart so none overlap.
  const roles = new Map();
  rows.forEach((m, i) => {
    const role = (m.rule.origin && m.rule.origin.role) || 'user';
    if (!roles.has(role)) roles.set(role, []);
    roles.get(role).push(i);
  });
  const roleNodes = [...roles.entries()]
    .map(([role, idx]) => ({ role, idx, h: Math.max(36, Math.min(idx.length * ROW - 14, 80)), y: idx.reduce((s, i) => s + yOf(i), 0) / idx.length }))
    .sort((a, b) => a.y - b.y);
  let floor = TOP;
  for (const n of roleNodes) {
    n.top = Math.max(floor, n.y - n.h / 2);
    floor = n.top + n.h + 10;
  }
  const overflow = floor - 10 - (H - 6);
  if (overflow > 0) for (const n of roleNodes) n.top -= overflow;

  const curve = (x1, y1, x2, y2) => {
    const c = (x2 - x1) / 2;
    return `M${x1},${y1.toFixed(1)} C${x1 + c},${y1.toFixed(1)} ${x2 - c},${y2.toFixed(1)} ${x2},${y2.toFixed(1)}`;
  };
  const links = [];
  const nodes = [];
  for (const n of roleNodes) {
    nodes.push(`<g class="node origin"><rect x="${left.x}" y="${n.top.toFixed(1)}" width="${left.w}" height="${n.h}" rx="8"/>
<text x="${left.x + 12}" y="${(n.top + n.h / 2 - 2).toFixed(1)}" class="t1">${esc(ROLE_LABELS[n.role] || n.role)}</text>
<text x="${left.x + 12}" y="${(n.top + n.h / 2 + 14).toFixed(1)}" class="t2">${n.idx.length} rule${n.idx.length === 1 ? '' : 's'}</text></g>`);
    n.idx.forEach((i, k) => {
      const y1 = n.top + ((k + 1) * n.h) / (n.idx.length + 1);
      links.push(`<path class="link" data-rule="${safeAttr(rows[i].rule.id)}" d="${curve(left.x + left.w, y1, mid.x, yOf(i))}"/>`);
    });
  }
  for (const s of scopes) {
    const top = TOP + s.start * ROW + 4;
    const h = (s.end - s.start + 1) * ROW - 8;
    const whole = s.key === '';
    const label = whole ? 'Whole project' : clip(s.key, 26);
    nodes.push(`<g class="node scope${whole ? ' whole' : ''}"><title>${esc(whole ? 'Whole project: in CLAUDE.md, loaded every session' : `${s.key}: loaded only with matching files`)}</title>
<rect x="${right.x}" y="${top}" width="${right.w}" height="${h}" rx="8"/>
<text x="${right.x + 12}" y="${top + h / 2 - 2}" class="t1">${esc(label)}</text>
<text x="${right.x + 12}" y="${top + h / 2 + 14}" class="t2">${whole ? 'always loaded' : 'with matching files'}</text></g>`);
    for (let i = s.start; i <= s.end; i++) {
      const y2 = top + ((i - s.start + 1) * h) / (s.end - s.start + 2);
      links.push(`<path class="link" data-rule="${safeAttr(rows[i].rule.id)}" d="${curve(mid.x + mid.w, yOf(i), right.x, y2)}"/>`);
    }
  }
  rows.forEach((m, i) => {
    const r = m.rule;
    const y = TOP + i * ROW + 5;
    const s = STATES[m.state];
    const o = r.origin || {};
    const meta = [r.id, o.date, [o.branch, o.commit && `@${o.commit}`].filter(Boolean).join(''), o.ticket].filter(Boolean).join(' · ');
    const badges = [];
    if (r.strength === 'block') badges.push('<tspan class="b hard">⛔ hard</tspan>');
    if (m.enforcement !== 'prose') badges.push('<tspan class="b chk">✓ check</tspan>');
    if (m.violations) badges.push(`<tspan class="b brk">${m.violations}× broken</tspan>`);
    if (m.session) badges.push('<tspan class="b ses">↩ session</tspan>');
    nodes.push(`<a href="#rule-${safeAttr(r.id)}" class="rulelink" data-rule="${safeAttr(r.id)}"><g class="node rule ${s.cls}">
<title>${esc(`${r.text}\n${s.label} · ${originLabel(o)}\nClick for the full history`)}</title>
<rect x="${mid.x}" y="${y}" width="${mid.w}" height="${ROW - 10}" rx="8"/>
<rect class="bar" x="${mid.x}" y="${y}" width="5" height="${ROW - 10}" rx="2"/>
<text x="${mid.x + 16}" y="${y + 17}" class="t1"><tspan class="sico">${s.icon}</tspan> ${esc(clip(r.text, 62))}</text>
<text x="${mid.x + 16}" y="${y + 33}" class="t2">${esc(clip(meta, 60 - badges.length * 9))}</text>
<text x="${mid.x + mid.w - 10}" y="${y + 33}" class="t2 badges" text-anchor="end">${badges.join(' ')}</text></g></a>`);
  });
  const head = (x, text, anchor = 'start') => `<text x="${x}" y="16" class="colhead" text-anchor="${anchor}">${text}</text>`;
  return `<div class="diagram-wrap"><svg class="diagram" viewBox="0 0 ${W} ${H}" role="img" aria-label="Where each rule came from, the rule, and where it applies">
${head(left.x, 'Where it came from')}${head(mid.x, 'Rule (click for its history)')}${head(right.x, 'Where it applies')}
<g class="links">${links.join('\n')}</g>
${nodes.join('\n')}
</svg></div>`;
}

function lifecycle(model) {
  const total = model.rules.length;
  if (!total) return '';
  const order = ['active', 'revisit-due', 'stale', 'expired', 'replaced', 'retired'];
  const segs = order
    .filter((k) => model.counts[k])
    .map((k) => `<span class="seg ${STATES[k].cls} k-${k}" style="flex:${model.counts[k]}" title="${STATES[k].label}: ${model.counts[k]}"></span>`)
    .join('');
  const legend = order
    .map((k) => `<li class="${model.counts[k] ? '' : 'zero'}"><span class="sw ${STATES[k].cls} k-${k}"></span><span class="ico" aria-hidden="true">${STATES[k].icon}</span> ${STATES[k].label} <b>${model.counts[k]}</b></li>`)
    .join('');
  return `<div class="stack" role="img" aria-label="Rules by lifecycle state">${segs}</div><ul class="legend">${legend}</ul>`;
}

function violationChart(model) {
  const broken = model.rules.filter((m) => m.violations).sort((a, b) => b.violations - a.violations).slice(0, 12);
  if (!broken.length) return '<p class="empty">No rule has been broken yet.</p>';
  const max = broken[0].violations;
  const rows = broken
    .map((m) => {
      const lw = (m.ledgerViolations / max) * 100;
      const hw = (m.localViolations / max) * 100;
      const tip = `${m.rule.id}: ${m.ledgerViolations} in the ledger, ${m.localViolations} on this machine only`;
      return `<a class="vrow" href="#rule-${safeAttr(m.rule.id)}" title="${esc(tip)}"><span class="vlabel"><b>${esc(m.rule.id)}</b> ${esc(clip(m.rule.text, 44))}</span>
<span class="vtrack">${lw ? `<span class="vbar led" style="width:${lw.toFixed(1)}%"></span>` : ''}${hw ? `<span class="vbar loc" style="width:${hw.toFixed(1)}%"></span>` : ''}</span><span class="vnum">${m.violations}</span></a>`;
    })
    .join('\n');
  return `<ul class="legend small"><li><span class="sw led"></span> In the ledger</li><li><span class="sw loc"></span> This machine only (waiting in the batch, or kept local)</li></ul>
<div class="vchart">${rows}</div>`;
}

function enforcementPanel(model) {
  const groups = [
    ['Hard rules', (m) => m.rule.strength === 'block', 'Blocked from the start, at edit time too'],
    ['Script checks', (m) => m.enforcement !== 'prose', 'Run at commit, push, PR and test runs; also outside Claude after /export-checks (pattern checks)'],
    ['Prose rules', (m) => m.enforcement === 'prose', 'No script can check them: a model reviews them at push / PR'],
  ];
  return `<div class="enf">${groups
    .map(([title, pick, sub]) => {
      const items = model.live.filter(pick);
      const list = items.length
        ? items.map((m) => `<li><a href="#rule-${safeAttr(m.rule.id)}"><b>${esc(m.rule.id)}</b> ${esc(clip(m.rule.text, 70))}</a></li>`).join('')
        : '<li class="none">None</li>';
      return `<div class="enfcol"><h3>${title} <span class="count">${items.length}</span></h3><p class="sub">${sub}</p><ul>${list}</ul></div>`;
    })
    .join('')}</div>`;
}

function historyEvent(h) {
  const parts = [h.event];
  if (h.checkpoint) parts.push(`at ${h.checkpoint}`);
  if (h.where) parts.push(h.where);
  if (h.outcome) parts.push(h.outcome);
  if (h.reason) parts.push(`(${h.reason})`);
  return parts.join(' ');
}

const linkIds = (text) =>
  esc(text).replace(/\b(r[0-9a-f]{4})\b/g, (id) => `<a href="#rule-${id}">${id}</a>`);

function ruleCard(m) {
  const r = m.rule;
  const o = r.origin || {};
  const s = STATES[m.state];
  const rows = [];
  const row = (k, v) => v && rows.push(`<dt>${k}</dt><dd>${v}</dd>`);
  row('Why', r.why ? esc(r.why) : '<span class="muted">No reason was given</span>');
  row('Applies to', r.scope.paths.length ? r.scope.paths.map((p) => `<code>${esc(p)}</code>`).join(' ') : 'Whole project (in CLAUDE.md, every session)');
  row('Enforced', esc(enforcementText(m)));
  row('Check', r.check && `<code>${esc(checkText(r.check))}</code>`);
  row('Ends', r.expiry && esc(expiryText(r.expiry)));
  row('Came from', esc(ROLE_LABELS[o.role] || o.role || 'unknown'));
  row('When', o.date && esc(o.date));
  row('Git', (o.branch || o.commit) && `<code>${esc([o.branch, o.commit && `@${o.commit}`].filter(Boolean).join(''))}</code>`);
  row('Ticket', o.ticket && `<code>${esc(o.ticket)}</code>`);
  row('Via', o.via && esc(o.via));
  if (m.session) {
    const cmd = `claude --resume ${m.session}`;
    row('Session', `<span class="resume"><code>${esc(cmd)}</code><button type="button" class="copy" data-copy="${esc(cmd)}">Copy</button></span><span class="muted"> run in the project folder to reopen the conversation</span>`);
  }
  row('Broken', m.violations ? `${m.violations} time${m.violations === 1 ? '' : 's'}${m.localViolations ? ` (${m.localViolations} on this machine only, not in the ledger yet)` : ''}` : null);
  if (m.staleItem) row('Stale', esc(m.staleItem.missing ? missingLabel(m.staleItem.missing) : 'names something that moved or went away'));
  if (r.replacedBy) row('Replaced by', `<a href="#rule-${safeAttr(r.replacedBy)}">${esc(r.replacedBy)}</a>`);
  const history = [...(r.history || [])]
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map((h) => `<li><time>${esc(h.date)}</time> ${linkIds(historyEvent(h))}</li>`)
    .join('');
  const badges = [
    r.strength === 'block' ? '<span class="chip hard">⛔ Hard rule</span>' : '',
    m.enforcement !== 'prose' ? '<span class="chip chk">✓ Script check</span>' : '',
    m.violations ? `<span class="chip brk">${m.violations}× broken</span>` : '',
  ].join('');
  return `<details class="rule ${s.cls}" id="rule-${safeAttr(r.id)}" data-state="${m.state}">
<summary><span class="rid">${esc(r.id)}</span><span class="rtext">${esc(r.text)}</span><span class="rbadges">${stateChip(m.state)}${badges}</span></summary>
<div class="body"><dl>${rows.join('')}</dl>
<h4>History</h4><ol class="timeline">${history}</ol></div></details>`;
}

const CSS = `
:root{color-scheme:light dark;
--bg:#f7f7f5;--surface:#ffffff;--surface-2:#f0f0ee;--line:#dcdcd8;--text:#191919;--text-2:#5f5f5f;--accent:#257de0;
--good:#0aac23;--warn:#fbb315;--serious:#f18a59;--critical:#dc3c3d;--ended:#9a9a9a;--led:#257de0;--loc:#84b9f3;--link:#b9c4d0}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--surface:#191919;--surface-2:#222222;--line:#333333;--text:#efefef;--text-2:#a3a3a3;
--accent:#338ced;--ended:#6f6f6f;--led:#338ced;--loc:#1757ac;--link:#4a5562}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:1180px;margin:0 auto;padding:28px 24px 64px}
header h1{font-size:24px;margin:0 0 2px;font-weight:650;letter-spacing:-.01em}
header p{margin:0;color:var(--text-2);font-size:13px}
h2{font-size:17px;margin:34px 0 4px;font-weight:620}
h2+.sub,section>.sub{margin:0 0 12px;color:var(--text-2);font-size:13px}
h3{font-size:14px;margin:0;font-weight:620}
h4{font-size:13px;margin:14px 0 6px;color:var(--text-2);font-weight:600}
code{font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--surface-2);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
a{color:inherit}
.muted,.sub{color:var(--text-2);font-size:13px}
.empty{color:var(--text-2);background:var(--surface);border:1px dashed var(--line);border-radius:10px;padding:18px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-top:20px}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.tile .value{font-size:30px;font-weight:650;line-height:1.1;font-variant-numeric:tabular-nums}
.tile .value .of{font-size:15px;color:var(--text-2);font-weight:500}
.tile .label{font-size:13px;font-weight:600;margin-top:2px}
.tile .sub{font-size:12px;margin-top:2px}
.meter{height:8px;border-radius:4px;background:var(--surface-2);margin:8px 0 4px;overflow:hidden}
.meter span{display:block;height:100%;background:var(--good);border-radius:4px}
.budget.over .meter span{background:var(--critical)}
.diagram-wrap{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px;overflow-x:auto}
.diagram{width:100%;min-width:820px;height:auto;display:block}
.diagram .colhead{font-size:12px;font-weight:600;fill:var(--text-2)}
.diagram .link{fill:none;stroke:var(--link);stroke-width:2;transition:stroke .15s,opacity .15s}
.diagram.focus .link{opacity:.25}.diagram.focus .link.hl{opacity:1;stroke:var(--accent)}
.diagram .node rect{fill:var(--surface-2);stroke:var(--line);stroke-width:1}
.diagram .node.scope.whole rect{fill:var(--surface);stroke:var(--accent);stroke-width:1.5}
.diagram .t1{font-size:13px;fill:var(--text);font-weight:560}
.diagram .t2{font-size:11px;fill:var(--text-2)}
.diagram .rule rect{fill:var(--surface)}
.diagram .rulelink:hover rect:not(.bar),.diagram .rulelink:focus rect:not(.bar){stroke:var(--accent);stroke-width:1.5}
.diagram .bar{stroke:none!important}
.diagram .st-active .bar{fill:var(--good)}.diagram .st-revisit .bar{fill:var(--warn)}.diagram .st-stale .bar{fill:var(--serious)}
.diagram .sico{font-size:11px}.diagram .st-active .sico{fill:var(--good)}.diagram .st-revisit .sico{fill:#b07a00}.diagram .st-stale .sico{fill:#c4571f}
.diagram .b{font-weight:600}.diagram .b.hard{fill:var(--critical)}.diagram .b.chk{fill:var(--accent)}.diagram .b.brk{fill:var(--text)}.diagram .b.ses{fill:var(--text-2)}
.stack{display:flex;gap:2px;height:22px;border-radius:6px;overflow:hidden;background:var(--surface)}
.seg{min-width:6px}
.k-active{background:var(--good)}.k-revisit-due{background:var(--warn)}.k-stale{background:var(--serious)}
.k-expired{background:var(--ended)}.k-replaced{background:var(--ended);opacity:.7}.k-retired{background:var(--ended);opacity:.45}
.legend{list-style:none;display:flex;flex-wrap:wrap;gap:6px 18px;padding:0;margin:10px 0 0;font-size:13px}
.legend li.zero{color:var(--text-2)}
.legend .sw{display:inline-block;width:11px;height:11px;border-radius:3px;vertical-align:-1px;margin-right:4px}
.legend.small{margin:0 0 10px}
.sw.led,.vbar.led{background:var(--led)}.sw.loc,.vbar.loc{background:var(--loc)}
.vchart{display:grid;gap:6px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px}
.vrow{display:grid;grid-template-columns:minmax(200px,360px) 1fr 36px;gap:12px;align-items:center;text-decoration:none;border-radius:6px;padding:2px 4px}
.vrow:hover{background:var(--surface-2)}
.vlabel{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vtrack{display:flex;gap:2px;height:14px}
.vbar{display:block;height:100%;border-radius:0 4px 4px 0}
.vnum{font-variant-numeric:tabular-nums;font-weight:600;text-align:right}
.enf{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.enfcol{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.enfcol .count{color:var(--text-2);font-weight:500}
.enfcol .sub{margin:2px 0 8px}
.enfcol ul{margin:0;padding:0;list-style:none;font-size:13px}
.enfcol li{padding:3px 0;border-top:1px solid var(--line)}
.enfcol li a{text-decoration:none}.enfcol li a:hover{text-decoration:underline}
.enfcol li.none{color:var(--text-2)}
.rule{background:var(--surface);border:1px solid var(--line);border-left:5px solid var(--line);border-radius:10px;margin:8px 0;scroll-margin-top:16px}
.rule.st-active{border-left-color:var(--good)}.rule.st-revisit{border-left-color:var(--warn)}.rule.st-stale{border-left-color:var(--serious)}
.rule.st-ended{opacity:.78}
.rule[open],.rule:target{box-shadow:0 0 0 2px var(--accent)}
.rule summary{cursor:pointer;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:10px 14px;list-style:none}
.rule summary::-webkit-details-marker{display:none}
.rid{font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text-2)}
.rtext{flex:1 1 380px;font-weight:540}
.rbadges{display:flex;gap:6px;flex-wrap:wrap}
.chip{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:600;padding:1px 8px;border-radius:999px;border:1px solid var(--line);background:var(--surface-2);white-space:nowrap}
.chip.st-active .ico{color:var(--good)}.chip.st-revisit .ico{color:#b07a00}.chip.st-stale .ico{color:#c4571f}.chip.st-ended .ico{color:var(--text-2)}
.chip.hard{color:var(--critical)}.chip.chk{color:var(--accent)}
.body{padding:0 16px 14px}
dl{display:grid;grid-template-columns:110px 1fr;gap:4px 14px;margin:0;font-size:14px}
dt{color:var(--text-2)}dd{margin:0}
.resume{display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap}
.copy{font:inherit;font-size:12px;padding:1px 8px;border-radius:6px;border:1px solid var(--line);background:var(--surface-2);color:var(--text);cursor:pointer}
.timeline{list-style:none;margin:0;padding:0 0 0 14px;border-left:2px solid var(--line);font-size:13px}
.timeline li{position:relative;padding:2px 0 6px 8px}
.timeline li::before{content:"";position:absolute;left:-20px;top:8px;width:10px;height:10px;border-radius:50%;background:var(--surface);border:2px solid var(--accent)}
.timeline time{font-variant-numeric:tabular-nums;color:var(--text-2);margin-right:6px}
footer{margin-top:40px;color:var(--text-2);font-size:12px}
@media (prefers-color-scheme:dark){.diagram .st-revisit .sico,.chip.st-revisit .ico{fill:var(--warn);color:var(--warn)}.diagram .st-stale .sico,.chip.st-stale .ico{fill:var(--serious);color:var(--serious)}}
@media (forced-colors:active){.seg,.sw,.vbar,.meter span{forced-color-adjust:none}}
`;

// No network, no eval: opens the rule a link points at, highlights a rule's links on hover, copies commands.
const SCRIPT = `
(function(){
  function openFromHash(){var id=decodeURIComponent(location.hash.slice(1));if(!id)return;var el=document.getElementById(id);
    if(el&&el.tagName==='DETAILS'){el.open=true;el.scrollIntoView({block:'start'});}}
  window.addEventListener('hashchange',openFromHash);openFromHash();
  var svg=document.querySelector('.diagram');
  if(svg){svg.querySelectorAll('.rulelink').forEach(function(a){var id=a.getAttribute('data-rule');
    function on(){svg.classList.add('focus');svg.querySelectorAll('.link[data-rule="'+id+'"]').forEach(function(l){l.classList.add('hl');});}
    function off(){svg.classList.remove('focus');svg.querySelectorAll('.link.hl').forEach(function(l){l.classList.remove('hl');});}
    a.addEventListener('mouseenter',on);a.addEventListener('mouseleave',off);a.addEventListener('focus',on);a.addEventListener('blur',off);});}
  document.querySelectorAll('button.copy').forEach(function(b){b.addEventListener('click',function(){
    var t=b.getAttribute('data-copy');if(navigator.clipboard){navigator.clipboard.writeText(t).then(function(){b.textContent='Copied';setTimeout(function(){b.textContent='Copy';},1500);});}});});
})();
`;

/** The whole page as one string. Pure: same ledger, same page (apart from `now`). */
export function buildPage(ledger, { local = new Map(), pending = {}, now = new Date(), project = '' } = {}) {
  const model = pageModel(ledger, { local, pending, now });
  const ended = model.rules.filter((m) => !LIVE.has(m.state));
  const title = project ? `Project rules: ${clip(project, 60)}` : 'Project rules';
  const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<header><h1>${esc(title)}</h1><p>never-say-it-twice · from .claude/never-say-it-twice/ledger.json · ${esc(stamp)} UTC · this page is a local file and makes no network calls</p></header>
${tiles(model)}
<section><h2>Where each rule came from and where it applies</h2><p class="sub">Whole-project rules sit in CLAUDE.md and load every session. Folder rules load only when Claude touches matching files. Click a rule for its history.</p>
${diagram(model)}</section>
<section><h2>Lifecycle</h2><p class="sub">Every rule the ledger has kept, ended ones included. Ended rules stay as history.</p>
${lifecycle(model)}</section>
<section><h2>How each rule is enforced</h2>
${enforcementPanel(model)}</section>
<section><h2>Times broken</h2><p class="sub">Each time a checkpoint blocked a rule. Approved violations are in the ledger; the rest count on this machine only.</p>
${violationChart(model)}</section>
<section><h2>All rules</h2><p class="sub">Rules in force first, then ended ones. Open one for its full history.</p>
${model.live.map(ruleCard).join('\n') || '<p class="empty">None in force.</p>'}
${ended.length ? `<h3 class="ended">Ended</h3>\n${ended.map(ruleCard).join('\n')}` : ''}
</section>
<footer>Change rules with /remember, drop them with /forget. Generated by never-say-it-twice; regenerate with /rules --open.</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// ---- Writing and opening ----------------------------------------------------------------------------------

/** Where the page goes: the plugin's data folder, else the OS temp folder. Never the project. */
export function pagePath(root, dir) {
  const name = `rules-${projectKey(root)}.html`;
  return dir ? path.join(dir, 'pages', name) : path.join(os.tmpdir(), 'never-say-it-twice', name);
}

export function writePage(root, html, dir) {
  const p = pagePath(root, dir);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, html, { mode: 0o600 });
  return p;
}

/**
 * Opens the file in the default browser: `open` on macOS, `xdg-open` elsewhere (NSIT_OPEN_CMD overrides, for
 * tests). Resolves true when the opener started and exited cleanly; false means "print the path instead".
 */
export function openFile(file, { env = process.env, platform = process.platform } = {}) {
  const cmd = env.NSIT_OPEN_CMD || (platform === 'darwin' ? 'open' : platform === 'win32' ? null : 'xdg-open');
  if (!cmd) return Promise.resolve(false);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, [file], { stdio: 'ignore', detached: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.unref();
      resolve(true); // still running (some openers stay up): it started
    }, 3000);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}
