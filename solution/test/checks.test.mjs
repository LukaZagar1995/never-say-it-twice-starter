// The pure parts of slice 3: check validation, diff parsing, scope, command classification, anchors, reports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyLedger, addRule, validateCheck } from '../lib/ledger.mjs';
import {
  parseDiff, inScope, patternViolations, commandViolations, classifyCommand, seedFrom, anchorsFor, editAddedLines,
  violationReport, testingReport, denyOutput, editTimeRules, proseRules, stripNonCommand,
} from '../lib/checks.mjs';
import { isTestingPrompt, TESTING_WORDS } from '../lib/checkpoint.mjs';
import { cleanDrafts } from '../lib/capture.mjs';
import { SAYS_TESTING, TEST_COMMANDS } from './fixtures.mjs';

const rule = (text, check, extra = {}) => {
  const ledger = emptyLedger();
  return addRule(ledger, { text, check, ...extra }, { git: { branch: 'main', commit: 'abc1234' } });
};

test('ledger: a check is optional, validated, and kept; bad checks are refused', () => {
  assert.equal(rule('Prefer small functions.').check, null);
  assert.deepEqual(rule('No console.log', { kind: 'forbid-pattern', pattern: 'console\\.log\\(' }).check, {
    kind: 'forbid-pattern',
    pattern: 'console\\.log\\(',
  });
  assert.deepEqual(validateCheck({ kind: 'forbid-command', pattern: 'npm', flags: 'i' }), { kind: 'forbid-command', pattern: 'npm', flags: 'i' });
  assert.throws(() => validateCheck({ kind: 'forbid-everything', pattern: 'x' }), /Unknown check kind/);
  assert.throws(() => validateCheck({ kind: 'forbid-pattern' }), /needs "pattern"/);
  assert.throws(() => validateCheck({ kind: 'forbid-pattern', pattern: '(' }), /not a valid regular expression/);
  assert.throws(() => validateCheck({ kind: 'forbid-pattern', pattern: 'x*' }), /matches everything/);
  assert.throws(() => validateCheck({ kind: 'forbid-pattern', pattern: 'x', flags: 'g' }), /flags/);
});

test('capture drafts keep a valid check and drop a broken one (the rule stays, as a prose rule)', () => {
  const out = cleanDrafts(
    [
      { text: 'Never use console.log in src.', scope: { paths: ['src/**'] }, check: { kind: 'forbid-pattern', pattern: 'console\\.log' } },
      { text: 'Never use var.', check: { kind: 'forbid-pattern', pattern: '(' } },
    ],
    { ledger: emptyLedger() }
  );
  assert.deepEqual(out[0].check, { kind: 'forbid-pattern', pattern: 'console\\.log' });
  assert.equal(out[1].check, null);
});

test('parseDiff: only added lines, with their new line numbers; deletions, context and headers skipped', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    'index 1..2 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -3,0 +4,2 @@ function x() {',
    '+console.log(1)',
    '+++ not a header, an added line starting with ++',
    '@@ -10 +11 @@',
    '-old line',
    '+new line',
    'diff --git a/gone.js b/gone.js',
    'deleted file mode 100644',
    '--- a/gone.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-console.log(2)',
    'diff --git "a/sp ace.js" "b/sp ace.js"',
    '--- "a/sp ace.js"',
    '+++ "b/sp ace.js"',
    '@@ -0,0 +1 @@',
    '+x',
    '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual(parseDiff(diff), [
    { file: 'src/a.js', line: 4, text: 'console.log(1)' },
    { file: 'src/a.js', line: 5, text: '++ not a header, an added line starting with ++' },
    { file: 'src/a.js', line: 11, text: 'new line' },
    { file: 'sp ace.js', line: 1, text: 'x' },
  ]);
  assert.deepEqual(parseDiff(''), []);
});

test('inScope: whole project, folders, globs, and bare patterns at any depth', () => {
  assert.ok(inScope([], 'anything/at/all.js'));
  assert.ok(inScope(['src/**'], 'src/a/b.ts'));
  assert.ok(!inScope(['src/**'], 'lib/src/a.ts'));
  assert.ok(inScope(['src/api'], 'src/api/users.js'));
  assert.ok(!inScope(['src/api'], 'src/apiary.js'));
  assert.ok(inScope(['src/**/*.ts'], 'src/x.ts'));
  assert.ok(!inScope(['src/**/*.ts'], 'src/x.js'));
  assert.ok(inScope(['*.test.js'], 'deep/down/a.test.js'));
  assert.ok(inScope(['src/*.{js,ts}'], 'src/a.ts'));
  assert.ok(!inScope(['src/*.{js,ts}'], 'src/a/b.ts'));
});

test('patternViolations: only files in scope; the plugin’s own files never count', () => {
  const r = rule('Never console.log in src', { kind: 'forbid-pattern', pattern: 'console\\.log\\(' }, { scope: { paths: ['src/**'] } });
  const added = [
    { file: 'src/a.js', line: 3, text: '  console.log(x)' },
    { file: 'scripts/b.js', line: 1, text: 'console.log(y)' },
    { file: 'src/c.js', line: 9, text: 'logger.info(x)' },
    { file: '.claude/never-say-it-twice/ledger.json', line: 5, text: '"console.log(" ' },
  ];
  assert.deepEqual(patternViolations([r], added).map((v) => `${v.file}:${v.line}`), ['src/a.js:3']);
  const g = rule('Never console.log', { kind: 'forbid-pattern', pattern: 'console\\.log' });
  const gen = [{ file: 'CLAUDE.md', line: 7, text: `- Never console.log [${g.id}]` }];
  assert.deepEqual(patternViolations([g], gen), [], 'generated rule lines are not violations');
});

test('commandViolations: matches the command, not commit messages or heredoc text; nsit is never blocked', () => {
  const r = rule('Use pnpm, never npm', { kind: 'forbid-command', pattern: '(^|[;&|]\\s*)npm\\s' });
  assert.equal(commandViolations([r], 'npm install lodash').length, 1);
  assert.equal(commandViolations([r], 'cd app && npm i').length, 1);
  assert.equal(commandViolations([r], 'pnpm add lodash').length, 0);
  assert.equal(commandViolations([r], 'git commit -m "npm install was replaced"').length, 0);
  assert.equal(commandViolations([r], "cat > notes.md <<'EOF'\nnpm install\nEOF").length, 0);
  assert.equal(commandViolations([r], 'nsit forget r1234 --reason "npm is fine now"').length, 0);
});

test('classifyCommand: commit, push, PR, and test runs / app starts', () => {
  const k = (c, seed) => {
    const o = classifyCommand(c, seed);
    return Object.keys(o).filter((x) => o[x]).join(',');
  };
  assert.equal(k('git commit -m "fix git push docs"'), 'commit');
  assert.equal(k('git -C sub commit -am wip'), 'commit,commitAll');
  assert.equal(k('git add -A && git commit -m "$(cat <<\'EOF\'\nAdd x\n\ngit push later\nEOF\n)"'), 'commit,gitAdd');
  assert.equal(k('git push -u origin feature'), 'push');
  assert.equal(k('git commit -m x && git push'), 'commit,push');
  assert.equal(k('gh pr create --title "x" --body "run npm test"'), 'pr');
  assert.equal(k("bash -c 'git commit -m x'"), 'commit');
  for (const c of TEST_COMMANDS) {
    assert.equal(k(c), 'test', c);
  }
  for (const c of ['ls -la', 'git status', 'git diff HEAD', 'npm install', 'pnpm add lodash', 'cat package.json', 'go build ./...', 'make build', 'npx tsc --noEmit', 'grep -r test src', 'echo "npm test"']) {
    assert.equal(k(c), '', c);
  }
});

test('classifyCommand: seeded from package.json scripts and Makefile targets', () => {
  const seed = seedFrom({
    packageJson: JSON.stringify({ scripts: { qa: 'jest --ci', ios: 'expo run:ios', serve: 'node server.js', lint: 'eslint .', build: 'tsc' } }),
    makefile: 'serve-local:\n\tgo run .\nsmoke:\n\t./smoke.sh\nbuild:\n\tgo build\nX := 1\n',
  });
  assert.deepEqual(seed.direct.filter((d) => !/^(pnpm|yarn|bun) /.test(d)).sort(), ['expo run:ios', 'node server.js']);
  assert.ok(seed.direct.includes('pnpm qa') && seed.direct.includes('yarn serve') && !seed.direct.includes('pnpm lint'));
  assert.deepEqual(seed.make, ['serve-local']);
  const t = (c) => classifyCommand(c, seed).test;
  assert.ok(t('npm run qa'), 'a script whose body runs tests');
  assert.ok(t('pnpm ios'), 'pnpm runs scripts by name');
  assert.ok(t('node server.js'), "the start script's command run directly");
  assert.ok(t('make serve-local'));
  assert.ok(!t('npm run lint'));
  assert.ok(!t('pnpm build'));
  assert.ok(!t('node scripts/migrate.js'));
});

test('anchorsFor: literal words a command needs, or null when it can’t tell', () => {
  assert.deepEqual(anchorsFor('(^|[;&|]\\s*)npm\\s'), ['npm']);
  assert.deepEqual(anchorsFor('axios|fetch\\('), ['axios', 'fetch(']);
  assert.deepEqual(anchorsFor('git push (-f|--force)'), ['git push ']);
  assert.deepEqual(anchorsFor('colou?r'), ['colo']);
  assert.deepEqual(anchorsFor('x+yz'), ['yz']);
  assert.equal(anchorsFor('a.b'), null);
  assert.equal(anchorsFor('npm|.'), null, 'one alternative without a literal: always ask Node');
  assert.equal(anchorsFor('\\x6e\\x70\\x6d'), null);
  // Every anchor really is in every match.
  for (const [p, s] of [['(^|[;&|]\\s*)npm\\s', 'x; npm i'], ['colou?r', 'color'], ['x+yz', 'xxxyz'], ['git push (-f|--force)', 'git push -f']]) {
    assert.ok(new RegExp(p).test(s));
    assert.ok(anchorsFor(p).some((a) => s.toLowerCase().includes(a)), p);
  }
});

test('editAddedLines: only lines the edit adds, with their line numbers', () => {
  const current = 'a\nb\nconsole.log(old)\nc\n';
  const edit = editAddedLines('Edit', { old_string: 'b\nconsole.log(old)', new_string: 'b\nconsole.log(old)\nconsole.log(new)' }, 'src/x.js', current);
  assert.deepEqual(edit, [{ file: 'src/x.js', line: 4, text: 'console.log(new)' }]);
  const write = editAddedLines('Write', { content: 'a\nb\nconsole.log(old)\nconsole.log(2)\n' }, 'src/x.js', current);
  assert.deepEqual(write.map((a) => a.text), ['console.log(2)']);
  const multi = editAddedLines('MultiEdit', { edits: [{ old_string: 'a', new_string: 'a2' }, { old_string: 'c\n', new_string: 'console.log(3)\n' }] }, 'src/x.js', current);
  assert.deepEqual(multi.map((a) => `${a.line}:${a.text}`), ['1:a2', '4:console.log(3)']);
});

test('reports: rule id, text, why, origin, file:line, and only two ways forward; short (D4)', () => {
  const r = rule('Use the logger, never console.log', { kind: 'forbid-pattern', pattern: 'console\\.log' }, { why: 'logs leak user data' });
  r.violations = 1;
  const reason = violationReport([{ rule: r, file: 'src/a.js', line: 12, text: '  console.log(user)' }], 'commit');
  assert.match(reason, /blocked this commit/);
  assert.match(reason, new RegExp(`\\[${r.id}\\] Use the logger, never console\\.log`));
  assert.match(reason, /why: logs leak user data/);
  assert.match(reason, /from: user · \d{4}-\d{2}-\d{2} · main@abc1234/);
  assert.match(reason, /broken 1 time\(s\) before/);
  assert.match(reason, /src\/a\.js:12: console\.log\(user\)/);
  assert.match(reason, /Two ways forward only: fix the code, then retry; or, if the user says the rule is wrong, change it first/);
  assert.match(reason, /No override, no temporary exception/);
  assert.ok(reason.length / 4 < 150, `${Math.ceil(reason.length / 4)} tokens`);
  const out = JSON.parse(denyOutput(reason));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  const ctx = testingReport([{ rule: r, file: 'src/a.js', line: 12, text: 'console.log(user)' }]);
  assert.match(ctx, /before testing/);
  assert.ok(ctx.length / 4 < 150);
  const key = 'sk-' + 'ant-' + 'a1B2c3D4e5F6g7H8i9J0kLmN';
  assert.ok(!violationReport([{ rule: r, file: 'a.js', line: 1, text: `console.log("${key}")` }], 'commit').includes(key), 'secrets in the line are masked');
});

test('editTimeRules: hard rules from the start, others once broken; prose rules have no check', () => {
  const ledger = emptyLedger();
  const soft = addRule(ledger, { text: 'No console.log', check: { kind: 'forbid-pattern', pattern: 'console\\.log' } });
  const hard = addRule(ledger, { text: 'No eval', strength: 'block', check: { kind: 'forbid-pattern', pattern: '\\beval\\(' } });
  const prose = addRule(ledger, { text: 'Keep handlers thin.' });
  assert.deepEqual(editTimeRules(ledger).map((r) => r.id), [hard.id]);
  soft.violations = 1;
  assert.deepEqual(editTimeRules(ledger).map((r) => r.id).sort(), [soft.id, hard.id].sort());
  assert.deepEqual(proseRules(ledger).map((r) => r.id), [prose.id]);
});

test('testing words: the user saying they are about to try the app', () => {
  for (const p of SAYS_TESTING) assert.ok(isTestingPrompt(p), p);
  for (const p of ['Add a test for parseDate', 'Why does the build fail?', 'Rename the button']) assert.ok(!isTestingPrompt(p), p);
  assert.ok(TESTING_WORDS.length > 3);
});

test('stripNonCommand: messages and heredocs are not commands', () => {
  assert.equal(stripNonCommand('git commit -m "git push"'), 'git commit -m msg');
  assert.ok(!stripNonCommand("gh pr create --body 'npm test'").includes('npm'));
});

