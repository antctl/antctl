// Builds a ledger with many valid rows straight into the file (the ledger module writes one row
// per transaction, far too slow for this many), times a full verify through the built app, then
// breaks two rows and checks they're found (P01 phase 6 tests). Prints one JSON line.
import { statSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { resolveCaller } from '../../dist/cli/caller.js';
import { GENESIS_HASH, chainHash, storedRowDigest } from '../../dist/ledger/canonical.js';
import { uuidv7 } from '../../dist/ledger/ids.js';
import { openLedger } from '../../dist/ledger/ledger.js';
import { loadSqlite } from '../../dist/ledger/sqlite.js';

const [dir, count] = process.argv.slice(2);
const rows = Number(count);
const file = path.join(dir, 'ledger', 'test.db');
const caller = resolveCaller({});
let ledger = await openLedger(file, { caller, create: true });
const machine = ledger.machine;
await ledger.close();

const { DatabaseSync } = await loadSqlite();
const db = new DatabaseSync(file);
// A rollback journal keeps the one big transaction from doubling the disk it needs.
db.exec('PRAGMA journal_mode = DELETE');
const insert = db.prepare(
  `INSERT INTO history (id, machine, seq, type, at, actor, origin, project, body, digest, hash)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
db.exec('BEGIN');
let previous = GENESIS_HASH;
const start = Date.parse('2026-01-01T00:00:00Z');
for (let seq = 1; seq <= rows; seq++) {
  const now = start + seq;
  const fields = {
    id: uuidv7(now),
    machine,
    seq,
    type: 'test.row',
    at: new Date(now).toISOString(),
    actor: 'local',
    origin: 'local',
    project: null,
  };
  const body = `{"n":${seq}}`;
  const digest = storedRowDigest(fields, body);
  previous = chainHash(previous, digest);
  insert.run(
    fields.id,
    machine,
    seq,
    fields.type,
    fields.at,
    'local',
    'local',
    null,
    body,
    digest,
    previous,
  );
}
db.exec('COMMIT');
db.close();
const size = statSync(file).size;

ledger = await openLedger(file, { caller });
let started = performance.now();
const full = await ledger.verify({ full: true });
const fullMs = performance.now() - started;
started = performance.now();
const incremental = await ledger.verify();
const incrementalMs = performance.now() - started;
await ledger.close();

const raw = new DatabaseSync(file);
const changed = Math.floor(rows / 2);
raw.prepare(`UPDATE history SET body = '{"n":0}' WHERE seq = ?`).run(changed);
raw.prepare('DELETE FROM history WHERE seq = ?').run(rows - 10);
raw.close();
ledger = await openLedger(file, { caller });
const broken = await ledger.verify({ full: true });
await ledger.close();

process.stdout.write(
  `${JSON.stringify({
    size,
    fullMs,
    incrementalMs,
    ok: full.ok,
    checked: full.chains[0]?.checked,
    incremental: incremental.chains[0],
    changed,
    problems: broken.chains[0]?.problems.map(({ kind, seq }) => ({ kind, seq })),
  })}\n`,
);
