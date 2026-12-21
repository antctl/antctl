import { hash } from 'node:crypto';

/** The hash before a machine's first row (ADR-0028). */
export const GENESIS_HASH = '0'.repeat(64);

/**
 * Canonical JSON (may change, ADR-0028): object keys sorted, no spaces, UTF-8. Properties that are
 * `undefined` are left out, as JSON does; anything JSON can't hold (functions, NaN, class
 * instances, `undefined` in an array) is refused, so the same content always gives the same text.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`not a JSON number: ${value}`);
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('only plain objects, arrays and JSON values can be stored');
      }
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, inner]) => inner !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(',')}}`;
    }
    default:
      throw new TypeError(`not a JSON value: ${typeof value}`);
  }
}

export function sha256(text: string): string {
  // The one-shot form: about a third cheaper per call than createHash, which verify notices.
  return hash('sha256', text, 'hex');
}

/** The fields of a history row that its digest covers: all of them except `digest` and `hash`. */
export interface DigestFields {
  id: string;
  machine: string;
  seq: number;
  type: string;
  at: string;
  actor: string;
  origin: string;
  project: string | null;
  body: unknown;
}

/** `digest = sha256(canonical row fields)`; the chain is over digests, so content can be scrubbed (ADR-0028). */
export function rowDigest(fields: DigestFields): string {
  return sha256(canonicalJson(fields));
}

/** `hash = sha256(previous hash + digest)`, one chain per machine (ADR-0028). */
export function chainHash(previousHash: string, digest: string): string {
  return sha256(previousHash + digest);
}

/**
 * The same digest as `rowDigest`, built from a stored row whose body is already canonical JSON
 * text, without parsing it again. Verifying a million rows depends on this staying cheap.
 */
export function storedRowDigest(fields: Omit<DigestFields, 'body'>, bodyText: string): string {
  const s = JSON.stringify;
  const project = fields.project === null ? 'null' : s(fields.project);
  return sha256(
    `{"actor":${s(fields.actor)},"at":${s(fields.at)},"body":${bodyText},"id":${s(fields.id)},` +
      `"machine":${s(fields.machine)},"origin":${s(fields.origin)},"project":${project},` +
      `"seq":${s(fields.seq)},"type":${s(fields.type)}}`,
  );
}
