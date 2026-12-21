// A serving process for one run (P06 phase 5), from the built app: it opens a pipe, starts a
// launcher on it and runs `<script>` as the launcher's turn, then prints one JSON line per fact it
// learns: `{"serving"}`, `{"launcher"}`, `{"agent"}`, and the agent's own lines. A test kills it to
// see the launcher end the agent's tree.
import { tmpdir } from 'node:os';
import path from 'node:path';
import { coreCaller } from '../../dist/cli/caller.js';
import { openLedger } from '../../dist/ledger/ledger.js';
import { PipeServer } from '../../dist/pipe/server.js';

const [dir, script] = process.argv.slice(2);
const out = (fact) => process.stdout.write(`${JSON.stringify(fact)}\n`);
const ledger = await openLedger(path.join(dir, 'ledger.db'), {
  caller: coreCaller(),
  create: true,
});
const server = await PipeServer.start({ ledger });
out({ serving: process.pid });
const launcher = await server.launch('fixture-run');
out({ launcher: launcher.process.pid });
void launcher.turn({
  program: process.execPath,
  args: [script],
  env: { ...process.env },
  cwd: tmpdir(),
  stdin: '',
  timeoutMs: 600_000,
  startTimeoutMs: 600_000,
  onStart: (pid) => out({ agent: pid }),
  onLine: (stream, line) => {
    if (stream === 'out') out(JSON.parse(line));
  },
});
