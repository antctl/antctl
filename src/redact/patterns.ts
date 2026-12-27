import { TOKEN_PREFIX } from '../name.js';

/**
 * A known shape of secret. Its `name` appears in the replacement, `[redacted:<name>]`, so keep
 * names short and stable. `regex` must have the `g` flag.
 */
export interface SecretPattern {
  name: string;
  regex: RegExp;
  /** What a hit is replaced by, when not `[redacted:<name>]`. */
  mark?: string;
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Patterns for exact secret values known to this process, e.g. the live run tokens it handed out
 * (ADR-0012 point 6), named `name`. Empty values are skipped.
 */
export function valuePatterns(values: readonly { name: string; value: string }[]): SecretPattern[] {
  return values
    .filter(({ value }) => value !== '')
    .map(({ name, value }) => ({ name, regex: new RegExp(escapeRegex(value), 'g') }));
}

/**
 * The shortest credential value hidden as an exact value (P08 phase 4): a shorter one would hide
 * ordinary words and keys everywhere, so it's left to the patterns, and `credential set` says so.
 */
export const MIN_HIDDEN_LENGTH = 6;

/** A known value of a credential, by its name: hidden wherever it appears (ADR-0012 point 6). */
export interface HiddenValue {
  name: string;
  value: string;
}

/**
 * The patterns for credential values (FR-07.10): each one long enough to hide (`MIN_HIDDEN_LENGTH`),
 * the longest first, so a value holding another is hidden whole.
 */
export function credentialPatterns(values: readonly HiddenValue[]): SecretPattern[] {
  return valuePatterns(
    values
      .filter(({ value }) => value.length >= MIN_HIDDEN_LENGTH)
      .sort((a, b) => b.value.length - a.value.length),
  );
}

/** How a stored password shows in what antctl sends on: `[hidden: <name>]`. */
export const HIDDEN_MARK = '[hidden: ';

/** The patterns for stored values in a text that leaves the machine (P78 R8), in every written form. */
export function storedPatterns(values: readonly HiddenValue[]): SecretPattern[] {
  return credentialPatterns(writtenForms(values)).map((one) => ({
    ...one,
    mark: `${HIDDEN_MARK}${one.name}]`,
  }));
}

const escaped = (text: string): string => JSON.stringify(text).slice(1, -1);

/**
 * The ways each value can be written in what a run prints: as it is, its spaces and line breaks as
 * one space, each of its lines, and each of these with JSON escapes (once, or twice for JSON inside
 * JSON). The longest first.
 */
export function writtenForms(values: readonly HiddenValue[]): HiddenValue[] {
  const forms = new Map<string, string>();
  for (const { name, value } of values) {
    const parts = [value.replace(/\s+/g, ' '), ...value.split('\n')]
      .map((part) => part.trim())
      .filter((part) => part.length >= MIN_HIDDEN_LENGTH);
    for (const part of [value, ...parts]) {
      for (const form of [part, escaped(part), escaped(escaped(part))]) {
        if (form !== '' && !forms.has(form)) forms.set(form, name);
      }
    }
  }
  return [...forms]
    .map(([value, name]) => ({ name, value }))
    .sort((a, b) => b.value.length - a.value.length);
}

/**
 * The secret patterns redacted before anything is stored (ADR-0012 point 6, FR-07.10). This is the
 * list to edit. Credential values go before it (`credentialPatterns`). Order matters: a private key
 * block goes first, so the patterns below never cut it in pieces.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    // The whole block, or everything after the header when the end line is missing.
    name: 'private-key',
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    name: 'run-token',
    regex: new RegExp(`\\b${escapeRegex(TOKEN_PREFIX)}[A-Za-z0-9_-]{16,}`, 'g'),
  },
  { name: 'github-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}/g },
  { name: 'github-token', regex: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { name: 'slack-token', regex: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: 'aws-access-key', regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  // OpenAI, Anthropic and other `sk-` keys.
  { name: 'sk-key', regex: /\bsk-[A-Za-z0-9_-]{20,}/g },
];
