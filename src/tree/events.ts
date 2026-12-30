// The ledger's rows a folder's tree is made from. They are a small part of the whole history, and
// nearly all of them are the same at every read, so a UI keeps them and reads only the new ones.
import { CHAIN_EVENTS } from '../ledger/chain.js';
import {
  FLOW_EVENTS,
  MERGE_EVENTS,
  WORK_EVENTS,
  type HistoryRow,
  type Ledger,
} from '../ledger/ledger.js';

/** The types of row the tree reads: `buildTree` and its history lines use no other. */
export const TREE_EVENTS: readonly string[] = [
  WORK_EVENTS.taskCreated,
  WORK_EVENTS.runStarted,
  WORK_EVENTS.runEnded,
  'transition',
  FLOW_EVENTS.started,
  FLOW_EVENTS.entry,
  FLOW_EVENTS.answer,
  FLOW_EVENTS.state,
  'request.raised',
  'request.up',
  'request.answered',
  'session.started',
  'session.ended',
  'session.routed',
  // Where a job's change is stands on its row.
  MERGE_EVENTS.merged,
  MERGE_EVENTS.undone,
];

/** Rows that say older rows were changed: what was kept is read anew. */
const REWRITES: readonly string[] = [CHAIN_EVENTS.scrubbed, CHAIN_EVENTS.restored];

const inOrder = (a: HistoryRow, b: HistoryRow): number =>
  a.at < b.at
    ? -1
    : a.at > b.at
      ? 1
      : a.machine < b.machine
        ? -1
        : a.machine > b.machine
          ? 1
          : a.seq - b.seq;

/** The tree's rows, kept between reads: each read adds what was written since the one before. */
export class KeptEvents {
  private rows: HistoryRow[] = [];
  /** The last row read: its place in the ledger and its id. */
  private last: { place: number; id: string } | undefined;

  constructor(private readonly ledger: Ledger) {}

  /** The rows from `since` on, oldest first: the same as `ledger.history` gives. */
  async from(since: string): Promise<HistoryRow[]> {
    let added = await this.added();
    // Another row at the last one's place, or none: the ledger was restored from a snapshot. Looked at
    // after the read, so a restore just before it isn't missed.
    if (
      this.last &&
      ((await this.ledger.rowIdAt(this.last.place)) !== this.last.id ||
        added.some(({ row }) => REWRITES.includes(row.type)))
    ) {
      this.forget();
      added = await this.added();
    }
    const end = added.at(-1);
    if (end) {
      this.last = { place: end.place, id: end.row.id };
      this.rows.push(...added.map(({ row }) => row).filter((row) => !REWRITES.includes(row.type)));
      this.rows.sort(inOrder);
    }
    const from = new Date(since).toISOString();
    return this.rows.filter((row) => row.at >= from);
  }

  private added(): Promise<{ place: number; row: HistoryRow }[]> {
    return this.ledger.rowsAfter([...TREE_EVENTS, ...REWRITES], this.last?.place ?? 0, -1);
  }

  private forget(): void {
    this.rows = [];
    this.last = undefined;
  }
}
