// The fake tool (fake-tool.mjs) that also keeps the arguments of each turn it serves, one file per
// turn, in `flags-args` beside its sessions, so a test reads what reached its command line.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const at = args.indexOf('--sessions');
if (at >= 0) {
  const dir = path.join(path.dirname(args[at + 1]), 'flags-args');
  mkdirSync(dir, { recursive: true });
  const turn = String(readdirSync(dir).length).padStart(4, '0');
  writeFileSync(path.join(dir, `${turn}.json`), JSON.stringify(args));
}
await import('./fake-tool.mjs');
