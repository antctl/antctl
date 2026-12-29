// One writer in the ledger concurrency test (P01 phase 4): opens the ledger, says "ready", waits
// for "go" on stdin so every writer starts at once, appends its rows, then prints what happened.
import { performance } from 'node:perf_hooks';
import { resolveCaller } from '../../dist/cli/caller.js';
import { openLedger } from '../../dist/ledger/ledger.js';

const [file, index, writes] = process.argv.slice(2);
const ledger = await openLedger(file, { caller: resolveCaller({}) });
process.stdout.write('ready\n');
await new Promise((resolve) => process.stdin.once('data', resolve));
process.stdin.pause();

const waits = [];
const errors = [];
for (let n = 0; n < Number(writes); n++) {
  const started = performance.now();
  try {
    await ledger.append({ type: 'test.write', body: { writer: Number(index), n } });
  } catch (error) {
    errors.push(String(error?.message ?? error));
  }
  waits.push(performance.now() - started);
}
const { busyRetries, slowTransactions } = ledger.db;
await ledger.close();
process.stdout.write(`${JSON.stringify({ waits, errors, busyRetries, slowTransactions })}\n`);
