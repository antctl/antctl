// Checks one page of a chain's rows. Pure computation with no database, so it runs the same in
// the main thread and in the hashing workers (chain-worker.ts).
import { canonicalJson, chainHash, sha256, storedRowDigest } from './canonical.js';

/** A history row as the chain check reads it, in column order. */
export type RawRow = [
  seq: number,
  id: string,
  type: string,
  at: string,
  actor: string,
  origin: string,
  project: string | null,
  body: string,
  digest: string,
  hash: string,
];

/**
 * One break: `missing` rows (seq `seq` to `through` are gone), a `changed` row (its content no
 * longer matches its digest), or a broken `link` (its hash doesn't follow from the row before).
 */
export interface ChainProblem {
  machine: string;
  kind: 'missing' | 'changed' | 'link';
  seq: number;
  through?: number;
  id?: string;
  type?: string;
  at?: string;
}

/** What a scrub row recorded about the row it scrubbed: its own id and the digest of what it kept. */
export interface ScrubRecord {
  scrub: string;
  kept: string;
}

/** One page of rows, in seq order, with what the row before it left. */
export interface Page {
  machine: string;
  rows: RawRow[];
  /** The seq the first row should have. */
  expected: number;
  /** The stored hash of the row before the first one. */
  previousHash: string;
  /** Every scrub's record, by the id of the row it scrubbed. */
  scrubs?: Record<string, ScrubRecord>;
}

/**
 * The body of a scrubbed row (FR-12.15): the scrub row's id, then the fields the scrub kept, the
 * ones state is rebuilt from. Its text is gone; its digest is kept, so the chain still checks.
 */
export function scrubbedBody(scrubRowId: string, kept: Record<string, unknown> = {}): string {
  const fields = canonicalJson(kept).slice(1, -1);
  return `{"scrubbed":${JSON.stringify(scrubRowId)}${fields === '' ? '' : `,${fields}`}}`;
}

/** The digest of the fields a scrub kept, recorded on its scrub row so `verify` checks them. */
export function keptDigest(kept: Record<string, unknown>): string {
  return sha256(canonicalJson(kept));
}

const SCRUBBED = /^\{"scrubbed":"[0-9a-f-]{36}"[,}]/;
/** A scrubbed body that kept nothing, as every scrub did before scrubs kept fields. */
const BARE = /^\{"scrubbed":"[0-9a-f-]{36}"\}$/;

export function isScrubbedBody(bodyText: string): boolean {
  return bodyText.startsWith('{"scrubbed":') && SCRUBBED.test(bodyText);
}

/**
 * True when a scrubbed row is as its scrub left it: the fields its scrub row recorded, under that
 * scrub's id; or, with no record, nothing kept. A changed kept field is a changed row.
 */
function scrubHolds(id: string, bodyText: string, scrubs: Page['scrubs']): boolean {
  const record = scrubs?.[id];
  if (!record) return BARE.test(bodyText);
  try {
    const { scrubbed, ...kept } = JSON.parse(bodyText) as Record<string, unknown>;
    return scrubbed === record.scrub && keptDigest(kept) === record.kept;
  } catch {
    return false;
  }
}

/**
 * Every break in one page: seq gaps, digests that don't match the content (a scrubbed row's
 * kept fields are checked against its scrub's record instead), and hashes that don't follow from
 * the stored hash before them.
 */
export function checkPage({ machine, rows, expected, previousHash, scrubs }: Page): ChainProblem[] {
  const problems: ChainProblem[] = [];
  let next = expected;
  let previous = previousHash;
  for (const [seq, id, type, at, actor, origin, project, bodyText, digest, hash] of rows) {
    let gap = false;
    if (seq !== next) {
      problems.push({ machine, kind: 'missing', seq: next, through: seq - 1 });
      gap = true;
    }
    const fields = { id, machine, seq, type, at, actor, origin, project };
    const holds = isScrubbedBody(bodyText)
      ? scrubHolds(id, bodyText, scrubs)
      : storedRowDigest(fields, bodyText) === digest;
    if (!holds) problems.push({ machine, seq, id, type, at, kind: 'changed' });
    // After missing rows the link is broken by definition; the gap is the problem to report.
    if (!gap && chainHash(previous, digest) !== hash) {
      problems.push({ machine, seq, id, type, at, kind: 'link' });
    }
    previous = hash;
    next = seq + 1;
  }
  return problems;
}
