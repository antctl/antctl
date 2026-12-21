// Redaction before storing (FR-07.10, FR-12.13; ADR-0012 point 6).
import { describe, expect, it } from 'vitest';
import { TOKEN_PREFIX } from '../src/name.js';
import { SECRET_PATTERNS } from '../src/redact/patterns.js';
import { redactJson, redactText } from '../src/redact/redact.js';

const SAMPLES: Record<string, string> = {
  'private-key': [
    '-----BEGIN OPENSSH PRIVATE KEY-----', // gitleaks:allow (a cut-off fake key)
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
    '-----END OPENSSH PRIVATE KEY-----',
  ].join('\n'),
  // Built from pieces, so this file never holds anything a secret scanner would flag.
  'run-token': `${TOKEN_PREFIX}${'Zx9_k2Lq-'.repeat(3)}`,
  'github-pat': ['github', 'pat', `11ABCDEFG${'0'.repeat(12)}`, 'abcXYZ09'.repeat(7)].join('_'),
  'github-token': ['gho', 'aB3d'.repeat(9)].join('_'),
  'slack-token': ['xoxb', '0'.repeat(10), '0'.repeat(13), 'AbCd'.repeat(6)].join('-'),
  'aws-access-key': ['AKIA', 'EXAMPLE0', 'EXAMPLE0'].join(''),
  'sk-key': ['sk', 'proj', 'abcd'.repeat(8)].join('-'),
};

describe('the secret patterns', () => {
  it('has a sample here for every pattern in the list', () => {
    expect(SECRET_PATTERNS.map((pattern) => pattern.name).sort()).toEqual(
      Object.keys(SAMPLES).sort(),
    );
  });

  for (const [name, sample] of Object.entries(SAMPLES)) {
    it(`replaces a ${name} with [redacted:${name}]`, () => {
      const result = redactText(`before ${sample} after`);
      expect(result.value).toBe(`before [redacted:${name}] after`);
      expect(result.redactions).toEqual([{ pattern: name, count: 1 }]);
    });
  }

  it('redacts a private key with no end line to the end of the text', () => {
    const text = 'key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nmore';
    expect(redactText(text).value).toBe('key:\n[redacted:private-key]');
  });

  it('leaves ordinary text alone', () => {
    const text =
      'task-runner sk-short ghp_short AKIA lowercase akiaiosfodnn7example ' +
      `${TOKEN_PREFIX}x desk-1234567890123456789012345`;
    expect(redactText(text)).toEqual({ value: text, redactions: [] });
  });

  it('counts every hit, and takes another list when given one', () => {
    const key = SAMPLES['aws-access-key']!;
    expect(redactText(`${key} and ${key}`).redactions).toEqual([
      { pattern: 'aws-access-key', count: 2 },
    ]);
    const custom = [{ name: 'my-value', regex: /hunter2/g }];
    expect(redactText(`pw hunter2 ${key}`, custom).value).toBe(`pw [redacted:my-value] ${key}`);
  });

  it('redacts every string in a JSON value, keys included, and copies the rest', () => {
    const key = SAMPLES['sk-key']!;
    const input = { a: key, list: [1, true, null, { [key]: key }], n: 2 };
    const result = redactJson(input);
    expect(result.value).toEqual({
      a: '[redacted:sk-key]',
      list: [1, true, null, { '[redacted:sk-key]': '[redacted:sk-key]' }],
      n: 2,
    });
    expect(result.redactions).toEqual([{ pattern: 'sk-key', count: 3 }]);
    expect(input.a).toBe(key);
  });
});
