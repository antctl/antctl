// Runs `pnpm check` on Linux in Docker, on every supported Node line (ADR-0003, NFR-12).
// The repo is mounted read-only and copied inside the container without node_modules, dist and
// trials, so the Windows install is never touched.
//
// Usage: node scripts/check-linux.mjs [nodeMajor ...]   (default: 24 26)
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pnpmVersion = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).packageManager.split('@')[1];
const lines = process.argv.length > 2 ? process.argv.slice(2) : ['24', '26'];

try {
  execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore' });
} catch {
  console.error(
    'check:linux: Docker is not running; start Docker and run `pnpm check:linux` again.',
  );
  process.exit(1);
}

const inside = [
  'set -e',
  'mkdir -p /work',
  'tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./trials --exclude=./.git -cf - . | tar -C /work -xf -',
  'cd /work',
  `npm install -g pnpm@${pnpmVersion} >/dev/null`,
  'pnpm install --frozen-lockfile',
  'pnpm check',
].join('\n');

let failed = false;
for (const line of lines) {
  console.log(`\n=== Node ${line} (Linux)`);
  const result = spawnSync(
    'docker',
    // `--init`: a first process that clears away ended ones, as a real machine has; without it a
    // process that was stopped still looks alive.
    ['run', '--rm', '--init', '-v', `${root}:/src:ro`, `node:${line}`, 'sh', '-c', inside],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    console.error(`check:linux: failed on Node ${line}`);
    failed = true;
  }
}
process.exitCode = failed ? 1 : 0;
