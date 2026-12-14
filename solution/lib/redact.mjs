// Refuses secrets and personal data before anything reaches the ledger (design D7).
// Every write into the ledger goes through assertClean(). It never returns or prints the matched value,
// only what kind of thing was found, so the refusal message itself can't leak it.

const SECRET_PATTERNS = [
  ['an API key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['an npm token', /\bnpm_[A-Za-z0-9]{30,}/],
  ['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a bearer token', /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ['a JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['credentials in a URL', /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i],
  ['a password or key value', /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*\S{4,}/i],
];

const PERSONAL_PATTERNS = [
  ['an email address', /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['a phone number', /(?:\+\d{1,3}[\s.-]?\d[\d\s.-]{6,}\d)|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b/],
  ['a national ID number', /\b\d{3}-\d{2}-\d{4}\b/],
  ['a bank account number (IBAN)', /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/],
];

function shannonBits(s) {
  const counts = {};
  for (const ch of s) counts[ch] = (counts[ch] || 0) + 1;
  let bits = 0;
  for (const n of Object.values(counts)) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Returns the kinds of sensitive content found in text, e.g. ["an API key"]. Never the values. */
export function findSensitive(text) {
  if (typeof text !== 'string' || text === '') return [];
  const found = new Set();
  for (const [kind, re] of [...SECRET_PATTERNS, ...PERSONAL_PATTERNS]) {
    if (re.test(text)) found.add(kind);
  }
  // Long random-looking strings: keys and tokens we have no pattern for. Plain hex (commit hashes) is allowed.
  for (const m of text.matchAll(/[A-Za-z0-9+/_=-]{32,}/g)) {
    const s = m[0];
    if (/^[0-9a-f]+$/i.test(s) && s.length <= 64) continue;
    if (/[0-9]/.test(s) && /[A-Za-z]/.test(s) && shannonBits(s) > 4.2) found.add('a key or token');
  }
  // Payment card numbers.
  for (const m of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) found.add('a payment card number');
  }
  return [...found];
}

/**
 * Returns the text with every secret or personal detail replaced by "[removed]". Used before anything the user
 * said is kept even briefly in local state or sent to the capture model.
 */
export function maskSensitive(text) {
  if (typeof text !== 'string' || text === '') return '';
  let out = text;
  for (const [, re] of [...SECRET_PATTERNS, ...PERSONAL_PATTERNS]) {
    out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), '[removed]');
  }
  out = out.replace(/[A-Za-z0-9+/_=-]{32,}/g, (s) =>
    /^[0-9a-f]+$/i.test(s) && s.length <= 64 ? s : /[0-9]/.test(s) && /[A-Za-z]/.test(s) && shannonBits(s) > 4.2 ? '[removed]' : s
  );
  out = out.replace(/\b(?:\d[ -]?){13,19}\b/g, (s) => {
    const d = s.replace(/\D/g, '');
    return d.length >= 13 && d.length <= 19 && luhnValid(d) ? '[removed]' : s;
  });
  return out;
}

export class SensitiveContentError extends Error {
  constructor(kinds) {
    super(
      `Refused: this looks like it contains ${kinds.join(', ')}. ` +
        'Secrets and personal data are never kept. Rephrase the rule without them.'
    );
    this.kinds = kinds;
  }
}

/** Throws SensitiveContentError if any string in the value (deeply) holds sensitive content. */
export function assertClean(value) {
  const kinds = new Set();
  const walk = (v) => {
    if (typeof v === 'string') findSensitive(v).forEach((k) => kinds.add(k));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  if (kinds.size) throw new SensitiveContentError([...kinds]);
}
