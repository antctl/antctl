// A stand-in for an agent that hangs (P06 phase 5): it starts a child that sleeps, prints
// `{"child": <pid>}` on stdout, and sleeps itself, so a test can see both end.
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
process.stdout.write(`${JSON.stringify({ child: child.pid })}\n`);
setTimeout(() => {}, 600_000);
