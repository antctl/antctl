// A recipe's `[servers] stop` for the tests (P08 phase 6): stops the process whose pid is in the file
// it's given, then moves the file to `<file>.stopped`, so the test knows it ran.
import { existsSync, readFileSync, renameSync } from 'node:fs';

const file = process.argv[2];
if (!file || !existsSync(file)) process.exit(0);
const pid = Number(readFileSync(file, 'utf8'));
try {
  process.kill(pid);
} catch {
  // Gone already.
}
renameSync(file, `${file}.stopped`);
