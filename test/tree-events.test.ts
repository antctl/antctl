// The tree of a folder's work is made from a few types of history row only, which the UI keeps between
// its reads: every type the tree looks at is on the list, what is kept is what the ledger has, and the
// rows of the UI are worked out once for each tree. FR-17.16, FR-17.22.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOW_EVENTS, WORK_EVENTS, type HistoryRow, type Ledger } from '../src/ledger/ledger.js';
import { buildTree } from '../src/tree/build.js';
import { KeptEvents, TREE_EVENTS } from '../src/tree/events.js';
import { allRows, nodeOf, rowsOf } from '../src/ui/model.js';
import { core, fleet, ok } from './goal-helpers.js';
import { REPO_DIR } from './helpers.js';
import { answerReport, endEntry, openEntry, startFlow, TWO_STEPS } from './p26-helpers.js';
import { projectFolder } from './work-helpers.js';
import { NO_DISK_WAIT_ENV } from '../src/name.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A colony with a project whose folder has two flow runs: one goes on, one is held. */
async function busyFolder(): Promise<{ home: string; folder: string; ledger: Ledger }> {
  const home = await fleet([]);
  const folder = projectFolder(home, 'shop');
  await ok(home, ['project', 'add', 'shop', folder]);
  const ledger = await core(home);
  closers.push(() => ledger.close());
  const first = await startFlow(ledger, TWO_STEPS, { project: 'shop' });
  await endEntry(ledger, first.entry, { reason: 'report', report: answerReport('pass') });
  const second = await startFlow(ledger, TWO_STEPS, { project: 'shop' });
  await endEntry(ledger, second.entry, { reason: 'report', report: answerReport('blocked') });
  await endEntry(ledger, await openEntry(ledger, first.run.id), {
    reason: 'report',
    report: answerReport('done'),
  });
  return { home, folder, ledger };
}

describe('the rows a tree is made from', () => {
  it('every type the tree looks at is on the list, or it would be missing without a word', () => {
    const source = readFileSync(path.join(REPO_DIR, 'src', 'tree', 'build.ts'), 'utf8');
    const named: Record<string, Record<string, string>> = { WORK_EVENTS, FLOW_EVENTS };
    const used = [
      ...source.matchAll(/(?:case |row\.type [!=]== )(?:'([^']+)'|(\w+_EVENTS)\.(\w+))/g),
    ]
      .map(([, text, list, key]) => text ?? named[list!]![key!]!)
      // The other `case`s are of states and kinds, which have no dot.
      .filter((type) => type.includes('.') || type === 'transition');
    expect(new Set(used).size).toBeGreaterThan(10);
    expect([...new Set(used)].filter((type) => !TREE_EVENTS.includes(type))).toEqual([]);
  });

  it('a tree made from them is the one made from the whole history', async () => {
    const { home, folder, ledger } = await busyFolder();
    const now = new Date();
    const whole = (since: string) => ledger.history({ since });
    const kept = new KeptEvents(ledger);
    const all = await buildTree(ledger, { home, folder, now, events: whole });
    expect(all.nodes.length).toBeGreaterThan(2);
    expect(all.history.length).toBeGreaterThan(2);
    expect(await buildTree(ledger, { home, folder, now })).toEqual(all);
    const events = (since: string) => kept.from(since);
    expect(await buildTree(ledger, { home, folder, now, events })).toEqual(all);
    // And again after more was written, when only the new rows are read.
    const reads = vi.spyOn(ledger, 'rowsAfter');
    await startFlow(ledger, TWO_STEPS, { project: 'shop' });
    const later = await buildTree(ledger, { home, folder, now, events: whole });
    expect(later.nodes.length).toBeGreaterThan(all.nodes.length);
    expect(await buildTree(ledger, { home, folder, now, events })).toEqual(later);
    expect(reads).toHaveBeenCalledOnce();
    expect(reads.mock.calls[0]![1]).toBeGreaterThan(0);
    // From a later moment on, only what was written since.
    const from = later.history
      .map((one) => one.at)
      .sort()
      .at(-1)!;
    expect(await kept.from(from)).toEqual(
      await ledger.history({ since: from, types: TREE_EVENTS }),
    );
  });

  it('what is kept is read anew when older rows were changed or the ledger was restored', async () => {
    const row = (id: string, seq: number, type = 'task.created') =>
      ({ id, seq, type, machine: 'm', at: `2026-01-01T00:00:0${seq}.000Z` }) as HistoryRow;
    let rows = [row('a', 1), row('b', 2)];
    const reads: number[] = [];
    const ledger = {
      rowIdAt: async (place: number) => rows[place - 1]?.id,
      rowsAfter: async (types: readonly string[], after: number, limit = 1) => {
        reads.push(after);
        const found = rows
          .map((one, i) => ({ place: i + 1, row: one }))
          .filter((one) => one.place > after && types.includes(one.row.type));
        return limit < 0 ? found : found.slice(0, limit);
      },
    } as unknown as Ledger;
    const kept = new KeptEvents(ledger);
    const ids = async () => (await kept.from('2026-01-01T00:00:00Z')).map((one) => one.id);
    expect(await ids()).toEqual(['a', 'b']);
    rows.push(row('c', 3), row('not the tree’s', 4, 'lane.state'));
    expect(await ids()).toEqual(['a', 'b', 'c']);
    expect(reads).toEqual([0, 2]);
    // An older row was scrubbed: a row at the end says so.
    rows = [row('a', 1), row('b, scrubbed', 2), row('c', 3), row('s', 5, 'ledger.scrubbed')];
    expect(TREE_EVENTS).not.toContain('ledger.scrubbed');
    expect(await ids()).toEqual(['a', 'b, scrubbed', 'c']);
    // Restored from a snapshot: another row, or none, stands where the last one was.
    rows = [row('a', 1), row('x', 2)];
    expect(await ids()).toEqual(['a', 'x']);
    // Restored to one that has the last one still, without a row before it: only a row says so.
    rows = [row('a, other', 1), row('x', 2), row('r', 6, 'ledger.restored')];
    expect(await ids()).toEqual(['a, other', 'x']);
    // Another machine's row comes later and is older: it stands where its time says.
    rows.push(row('y', 4), row('older', 3));
    expect(await ids()).toEqual(['a, other', 'x', 'older', 'y']);
    expect((await kept.from('2026-01-01T00:00:03Z')).map((one) => one.id)).toEqual(['older', 'y']);
  });
});

describe('the rows the UI shows', () => {
  it('are the same as worked out anew, and are worked out once for each tree', async () => {
    const { home, folder, ledger } = await busyFolder();
    const data = await buildTree(ledger, { home, folder });
    expect(allRows(data)).toEqual(rowsOf(data, new Set()));
    expect(allRows(data)).toBe(allRows(data));
    for (const node of data.nodes) expect(nodeOf(data, node.id)).toBe(node);
    expect(nodeOf(data, 'none')).toBeUndefined();
    // Another read of the same work has its own.
    const again = await buildTree(ledger, { home, folder });
    expect(allRows(again)).not.toBe(allRows(data));
  });
});
