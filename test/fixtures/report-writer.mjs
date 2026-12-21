// Hands in a run's report from another process (P04 phase 10 tests). Inside the write that stores
// it, it makes the file `signal` and holds the write for `holdMs`, so the test's own report for the
// same run comes in meanwhile. Prints `stored`, or `refused: <why>`.
import { writeFileSync } from 'node:fs';
import { coreCaller, runCaller } from '../../dist/cli/caller.js';
import { openLedger } from '../../dist/ledger/ledger.js';

const [file, run, task, signal, holdMs] = process.argv.slice(2);
const ledger = await openLedger(file, {
  caller: coreCaller(),
  insideWrite: (label) => {
    if (label !== 'append run.report') return;
    writeFileSync(signal, '');
    const until = Date.now() + Number(holdMs);
    while (Date.now() < until) {
      // hold the write
    }
  },
});
try {
  await ledger.as(runCaller({ run, task, runKind: 'check', turn: 1 })).append({
    type: 'run.report',
    body: { run, task, via: 'command', status: 'done', summary: 'from another process' },
  });
  process.stdout.write('stored\n');
} catch (error) {
  process.stdout.write(`refused: ${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  await ledger.close();
}
