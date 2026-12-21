// Takes a lease in the ledger and holds it until killed (P01 phase 5 tests).
import { resolveCaller } from '../../dist/cli/caller.js';
import { openLedger } from '../../dist/ledger/ledger.js';
import { ownStartTime } from '../../dist/proc/start-time.js';

const [file, name] = process.argv.slice(2);
const ledger = await openLedger(file, { caller: resolveCaller({}) });
const result = await ledger.takeLease(name);
process.stdout.write(
  `${JSON.stringify({ taken: result.taken, pid: process.pid, startedAt: ownStartTime() })}\n`,
);
setInterval(() => undefined, 1 << 30);
