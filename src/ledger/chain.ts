// Checking the checksum chain (ADR-0028 "The checksum chain"; FR-12.14–FR-12.16). Each machine's
// rows form one chain: seq 1, 2, 3... with `hash = sha256(previous hash + digest)`. Checking from a
// checkpoint walks only the rows after it, and compares the row count before it with the one the
// checkpoint recorded, so a deleted old row still shows up.
import { GENESIS_HASH } from './canonical.js';
import {
  isScrubbedBody,
  keptDigest,
  scrubbedBody,
  type ChainProblem,
  type RawRow,
  type ScrubRecord,
} from './chain-page.js';
import { PagePool } from './chain-pool.js';
import type { Db } from './db.js';

export { isScrubbedBody, keptDigest, scrubbedBody, type ChainProblem };

/** Event types the ledger writes about itself (may change). */
export const CHAIN_EVENTS = {
  checkpoint: 'ledger.checkpoint',
  reanchored: 'ledger.reanchored',
  scrubbed: 'ledger.scrubbed',
  restored: 'ledger.restored',
} as const;

/** The most breaks a re-anchor row lists one by one; past that it accepts them all (may change). */
export const MAX_ACCEPTED = 1_000;

/** A chain row a checkpoint or re-anchor points at. */
export interface ChainPoint {
  seq: number;
  id: string;
  digest: string;
}

export interface AcceptedProblem extends ChainProblem {
  /** The seq of the re-anchor row that accepted it. */
  by: number;
}

export interface ChainReport {
  machine: string;
  /** Where checking started: the chain's first row, or the row after a checkpoint. */
  from: 'start' | 'checkpoint';
  /** The checkpoint (or re-anchor) row checking started from. */
  anchor?: number;
  /** Why a check from a checkpoint fell back to the whole chain, e.g. an old row was deleted. */
  fellBack?: string;
  checked: number;
  /** Rows in the chain up to `last`. */
  rows: number;
  last?: ChainPoint;
  /** The type of the last row checked. */
  lastType?: string;
  problems: ChainProblem[];
  accepted: AcceptedProblem[];
}

interface Acceptance {
  machine: string;
  seq: number;
  all: boolean;
  keys: Set<string>;
}

const problemKey = (p: { machine: string; kind: string; seq: number }): string =>
  `${p.machine}\u0000${p.kind}\u0000${p.seq}`;

function asPoint(value: unknown): ChainPoint | undefined {
  const point = value as Partial<ChainPoint> | null | undefined;
  if (
    point &&
    Number.isSafeInteger(point.seq) &&
    typeof point.id === 'string' &&
    typeof point.digest === 'string'
  ) {
    return { seq: point.seq!, id: point.id, digest: point.digest };
  }
  return undefined;
}

/** What every re-anchor row accepted (read in full: there are few of them). */
function acceptances(db: Db): Acceptance[] {
  return db
    .prepare('SELECT machine, seq, body FROM history WHERE type = ? ORDER BY machine, seq')
    .all(CHAIN_EVENTS.reanchored)
    .flatMap((raw) => {
      const body = parseObject(String(raw.body));
      if (!body) return [];
      const list = Array.isArray(body.accepted) ? (body.accepted as ChainProblem[]) : [];
      return [
        {
          machine: String(raw.machine),
          seq: Number(raw.seq),
          all: body.all === true,
          keys: new Set(list.map(problemKey)),
        },
      ];
    });
}

/**
 * What every scrub row recorded, by the id of the row it scrubbed (read in full: there are few of
 * them). A scrub from before scrubs kept fields recorded nothing.
 */
function scrubRecords(db: Db): Record<string, ScrubRecord> {
  const records: Record<string, ScrubRecord> = {};
  for (const raw of db
    .prepare('SELECT id, body FROM history WHERE type = ?')
    .all(CHAIN_EVENTS.scrubbed)) {
    const body = parseObject(String(raw.body));
    if (typeof body?.row === 'string' && typeof body.kept === 'string') {
      records[body.row] = { scrub: String(raw.id), kept: body.kept };
    }
  }
  return records;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The re-anchor that accepted `problem`, if any: one later in the same chain, or in another chain. */
function acceptedBy(problem: ChainProblem, all: Acceptance[]): number | undefined {
  const key = problemKey(problem);
  for (const a of all) {
    const later = a.machine !== problem.machine || a.seq > problem.seq;
    if (later && (a.all || a.keys.has(key))) return a.seq;
  }
  return undefined;
}

/** Rows read at a time while checking. */
const PAGE_ROWS = 10_000;

interface Start {
  afterSeq: number;
  previousHash: string;
  rowsBefore: number;
}

/**
 * Where to start checking `machine`'s chain: after its latest checkpoint or re-anchor, when the
 * rows before it still match what it recorded; otherwise from the first row.
 */
function startPoint(db: Db, machine: string): { start: Start; anchor?: number; fellBack?: string } {
  const fromStart: Start = { afterSeq: 0, previousHash: GENESIS_HASH, rowsBefore: 0 };
  const anchor = db
    .prepare(
      `SELECT seq, body FROM history WHERE machine = ? AND type IN (?, ?)
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(machine, CHAIN_EVENTS.checkpoint, CHAIN_EVENTS.reanchored);
  if (!anchor) return { start: fromStart };
  const anchorSeq = Number(anchor.seq);
  const body = parseObject(String(anchor.body));
  const last = asPoint(body?.last);
  const recorded = body?.rows;
  if (!last || typeof recorded !== 'number') return { start: fromStart };
  const count = Number(
    db
      .prepare('SELECT count(*) AS n FROM history WHERE machine = ? AND seq <= ?')
      .get(machine, last.seq)?.n,
  );
  if (count !== recorded) {
    return {
      start: fromStart,
      anchor: anchorSeq,
      fellBack: `checkpoint #${anchorSeq} recorded ${recorded} rows up to #${last.seq}, and ${count} are there now: an old row was deleted`,
    };
  }
  const row = db
    .prepare('SELECT id, digest, hash FROM history WHERE machine = ? AND seq = ?')
    .get(machine, last.seq);
  if (!row || row.id !== last.id || row.digest !== last.digest) {
    return {
      start: fromStart,
      anchor: anchorSeq,
      fellBack: `row #${last.seq}, where checkpoint #${anchorSeq} ends, has changed`,
    };
  }
  return {
    start: { afterSeq: last.seq, previousHash: String(row.hash), rowsBefore: count },
    anchor: anchorSeq,
  };
}

/** Walks one chain from `start` a page at a time, recording every break. */
async function walk(
  db: Db,
  machine: string,
  start: Start,
  scrubs: Record<string, ScrubRecord>,
): Promise<Omit<ChainReport, 'from' | 'accepted'>> {
  const page = db.prepare(
    `SELECT seq, id, type, at, actor, origin, project, body, digest, hash
     FROM history WHERE machine = ? AND seq > ? ORDER BY seq LIMIT ${PAGE_ROWS}`,
  );
  // Rows as arrays: much cheaper than an object per row.
  page.setReturnArrays(true);
  const top = Number(
    db.prepare('SELECT max(seq) AS top FROM history WHERE machine = ?').get(machine)?.top ?? 0,
  );
  const pool = PagePool.open(top - start.afterSeq);
  const checks: Promise<ChainProblem[]>[] = [];
  let expected = start.afterSeq + 1;
  let previousHash = start.previousHash;
  let checked = 0;
  let lastRow: RawRow | undefined;
  try {
    for (;;) {
      const rows = page.all(machine, expected - 1) as unknown as RawRow[];
      if (rows.length === 0) break;
      checks.push(pool.check({ machine, rows, expected, previousHash, scrubs }));
      // A few pages ahead of the workers at most, so memory stays bounded.
      if (pool.size > 0 && checks.length % (pool.size * 2) === 0) await checks.at(-pool.size);
      lastRow = rows.at(-1)!;
      expected = lastRow[0] + 1;
      previousHash = lastRow[9];
      checked += rows.length;
      if (rows.length < PAGE_ROWS) break;
    }
    const problems = (await Promise.all(checks)).flat();
    const report: Omit<ChainReport, 'from' | 'accepted'> = {
      machine,
      checked,
      rows: start.rowsBefore + checked,
      problems,
    };
    if (lastRow) {
      report.last = { seq: lastRow[0], id: lastRow[1], digest: lastRow[8] };
      report.lastType = lastRow[2];
    }
    return report;
  } finally {
    await pool.close();
  }
}

/**
 * Checks every machine's chain, from each one's latest checkpoint or in `full`, inside one read
 * transaction so the rows can't change underneath. Breaks a re-anchor accepted are listed apart.
 */
export async function checkChains(
  db: Db,
  options: { full?: boolean } = {},
): Promise<ChainReport[]> {
  db.sql.exec('BEGIN');
  try {
    const machines = db
      .prepare('SELECT DISTINCT machine FROM history ORDER BY machine')
      .all()
      .map((raw) => String(raw.machine));
    const accepting = acceptances(db);
    const scrubs = scrubRecords(db);
    const reports: ChainReport[] = [];
    for (const machine of machines) {
      const point = options.full
        ? { start: { afterSeq: 0, previousHash: GENESIS_HASH, rowsBefore: 0 } }
        : startPoint(db, machine);
      const walked = await walk(db, machine, point.start, scrubs);
      const report: ChainReport = {
        ...walked,
        from: point.start.afterSeq > 0 ? 'checkpoint' : 'start',
        problems: [],
        accepted: [],
      };
      if (point.start.afterSeq > 0 && point.anchor !== undefined) report.anchor = point.anchor;
      if ('fellBack' in point && point.fellBack !== undefined) report.fellBack = point.fellBack;
      for (const problem of walked.problems) {
        const by = acceptedBy(problem, accepting);
        if (by === undefined) report.problems.push(problem);
        else report.accepted.push({ ...problem, by });
      }
      reports.push(report);
    }
    return reports;
  } finally {
    if (db.sql.isTransaction) db.sql.exec('COMMIT');
  }
}

/** The first break across all chains: the lowest seq of this machine's chain, then the others. */
export function firstProblem(reports: ChainReport[], machine: string): ChainProblem | undefined {
  const all = reports.flatMap((report) => report.problems);
  const own = all.filter((p) => p.machine === machine);
  return [...(own.length > 0 ? own : all)].sort((a, b) => a.seq - b.seq)[0];
}
