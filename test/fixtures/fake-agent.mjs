// A stand-in for an agent tool's process (P05 phase 2): started by a test as a run's agent, it
// waits for one line on stdin, `{"calls": [...], "env": {...}}`, runs each call one after another
// as its own children, and prints one JSON line with each call's exit code, stdout and stderr;
// then it exits. A call is `[...args]`, run as `node <entry> ...args` (`entry` is argv[2]), or
// `{"program": "...", "args": [...]}`, run as it is (e.g. a shell).
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const entry = process.argv[2];
const lines = createInterface({ input: process.stdin });
lines.once('line', (line) => {
  lines.close();
  process.stdin.destroy();
  const { calls, env } = JSON.parse(line);
  const results = calls.map((call) => {
    const [program, args] = Array.isArray(call)
      ? [process.execPath, [entry, ...call]]
      : [call.program, call.args];
    const result = spawnSync(program, args, { env, encoding: 'utf8' });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  });
  process.stdout.write(`${JSON.stringify(results)}\n`, () => process.exit(0));
});
