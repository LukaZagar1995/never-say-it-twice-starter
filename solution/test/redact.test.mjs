import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSensitive, assertClean, SensitiveContentError } from '../lib/redact.mjs';

// Fake secrets are assembled at run time, so no file in the repo looks like it holds a real one.
const fake = {
  anthropic: 'sk-' + 'ant-' + 'a1B2c3D4e5F6g7H8i9J0kLmN',
  github: 'gh' + 'p_' + 'A'.repeat(20) + '1234567890ab',
  aws: 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  slack: 'xo' + 'xb-' + '1234567890-abcdefghij',
  pem: '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  url: 'postgres' + '://admin:hunter22' + '@db.internal:5432/app',
  password: 'pass' + 'word=Sup3rS3cret!',
  random: 'Zk9' + 'qW2xLm8PvR4tY7uB1nC5dF3gH6jK0sA9eQ',
};

test('finds each kind of secret, without returning the value', () => {
  for (const [name, value] of Object.entries(fake)) {
    const kinds = findSensitive(`Use ${value} for the staging server`);
    assert.ok(kinds.length > 0, `missed ${name}`);
    for (const k of kinds) assert.ok(!k.includes(value), 'kind must not echo the value');
  }
});

test('finds personal data', () => {
  assert.deepEqual(findSensitive('Ask jane.doe@acme-health.com first'), ['an email address']);
  assert.ok(findSensitive('Call +44 20 7946 0958 if it fails').includes('a phone number'));
  assert.ok(findSensitive('Patient SSN 123-45-6789').includes('a national ID number'));
  assert.ok(findSensitive('Card 4111 1111 1111 1111').includes('a payment card number'));
  assert.ok(findSensitive('IBAN GB82 WEST 1234 5698 7654 32').includes('a bank account number (IBAN)'));
});

test('lets ordinary rules through', () => {
  const ok = [
    'Use fetch for HTTP calls; never add axios.',
    'Refresh the access token before retrying a 401, see fix commit 3f9a2c1d4e5b6a7c8d9e0f1a2b3c4d5e6f7a8b9c.',
    'Keep components in src/ui/** presentational; data loading lives in src/api/**.',
    'Run pnpm test, not npm test; the lockfile is pnpm-lock.yaml.',
    'Use user@example.com in fixtures, never a real address.',
    'Revisit on 2027-02-14 whether to move to the new router.',
    'Pin react-native to 0.76.5 until the upgrade branch is merged.',
  ];
  for (const text of ok) assert.deepEqual(findSensitive(text), [], text);
});

test('assertClean looks into nested objects and throws a clean message', () => {
  assert.doesNotThrow(() => assertClean({ text: 'Use fetch', scope: { paths: ['src/**'] } }));
  assert.throws(
    () => assertClean({ text: 'ok', why: `token is ${fake.github}` }),
    (err) => err instanceof SensitiveContentError && !err.message.includes(fake.github)
  );
});

test('maskSensitive replaces secrets and personal data, keeps the rest', async () => {
  const { maskSensitive } = await import('../lib/redact.mjs');
  for (const value of Object.values(fake)) {
    const out = maskSensitive(`Use ${value} for staging`);
    assert.ok(!out.includes(value), out);
    assert.match(out, /\[removed\]/);
  }
  assert.equal(maskSensitive('Always use pnpm; see commit 3f9a2b1c'), 'Always use pnpm; see commit 3f9a2b1c');
  assert.ok(!maskSensitive('mail jane.doe@acme-health.com').includes('jane'));
});
