// P75, `status` faster: what it says stays the same, however long ago you last looked.
import path from 'node:path';
// The one test that writes many rows at once, behind the ledger's back.
// eslint-disable-next-line no-restricted-imports
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { visibleFor } from '../src/ledger/visible.js';
import { localCaller } from '../src/cli/caller.js';
import { sinceLines, sinceYouLooked } from '../src/desk/since.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger, type Ledger } from '../src/ledger/ledger.js';
import { assign, fleet, ok, withCore } from './goal-helpers.js';

/** `count` rows nobody looks for, as a busy week writes them. */
function manyRows(home: string, count: number): void {
  const sql = new DatabaseSync(ledgerFile(home));
  sql.exec('BEGIN');
  const row = sql.prepare(
    `INSERT INTO history (id, machine, seq, type, at, actor, origin, project, body, digest, hash)
     VALUES (?, 'other', ?, 'test.row', '2026-12-01T00:00:00.000Z', 'core', 'core', NULL, '{}', 'x', 'x')`,
  );
  for (let i = 1; i <= count; i++) row.run(`test-${i}`, i);
  sql.exec('COMMIT');
  sql.close();
}

async function asYou<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedger(ledgerFile(home), { caller: localCaller() });
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

describe('since you last looked', () => {
  it('names what finished last, also after more than 5,000 other rows', async () => {
    const home = await fleet(['ana']);
    const task = await assign(home, ['ana', '--task', 'Paint the fence']);
    await asYou(home, async (ledger) => {
      await ledger.markLooked(await ledger.historyEnd());
    });
    manyRows(home, 5_200);
    await withCore(home, async (ledger) => {
      await ledger.moveTask(task, 'running', 'a test');
      await ledger.moveTask(task, 'done', 'a test');
    });
    await asYou(home, async (ledger) => {
      const visible = await visibleFor(ledger, path.resolve(home));
      const since = await sinceYouLooked(ledger, visible, true);
      expect(sinceLines(since, visible).join('\n')).toContain('Paint the fence');
      expect(since.others).toBeGreaterThanOrEqual(5_200);
    });
    // `status` counts it too: nothing to do about it, so it isn't named there.
    const status = await ok(home, ['status']);
    expect(status).toMatch(/^done since you last looked \(1\)/m);
    expect(status).toContain('nothing to do about them: `antctl tree` lists them');
  });
});
