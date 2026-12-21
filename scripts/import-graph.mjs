// Counts the antctl modules (files under dist/) one command loads (P20 phase 2, P21 part 3).
//
//   node scripts/import-graph.mjs [--list] [--dist <dir>] <command and its arguments>
//   node scripts/import-graph.mjs inbox --colony <dir>
//
// It runs the built `dist/bin.js` in a child process with a module `load` hook that records every
// file loaded from dist/, statics and dynamic imports alike, then prints how many it was. `--list`
// also prints them. The script's own flags come first; everything after them is the command line
// (output of the command itself is dropped, its errors are shown). Build first (`pnpm build`).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const OUT_ENV = 'ANTCTL_IMPORT_GRAPH_OUT';
const DIST_ENV = 'ANTCTL_IMPORT_GRAPH_DIST';
const here = fileURLToPath(import.meta.url);

// The hook: runs in the loader thread, appends the URL of every file it loads from dist/.
export async function load(url, context, nextLoad) {
  const out = process.env[OUT_ENV];
  const dist = process.env[DIST_ENV];
  if (out && dist && url.startsWith(dist)) appendFileSync(out, `${url}\n`);
  return nextLoad(url, context);
}

if (isMainThread && process.env[OUT_ENV]) {
  // Child, preloaded with `--import`: install the hook before `bin.js` loads.
  register(import.meta.url);
} else if (isMainThread) {
  main();
}

function main() {
  const argv = process.argv.slice(2);
  let list = process.env.IMPORT_GRAPH_LIST === '1';
  let dist = path.resolve(path.dirname(here), '..', 'dist');
  for (;;) {
    if (argv[0] === '--list') {
      list = true;
      argv.shift();
    } else if (argv[0] === '--dist' && argv[1] !== undefined) {
      dist = path.resolve(argv[1]);
      argv.splice(0, 2);
    } else break;
  }
  const bin = path.join(dist, 'bin.js');
  if (!existsSync(bin)) {
    process.stderr.write(`no ${bin}: build first (pnpm build)\n`);
    process.exit(2);
  }
  const folder = mkdtempSync(path.join(tmpdir(), 'import-graph-'));
  const out = path.join(folder, 'loaded.txt');
  try {
    const result = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(here).href, bin, ...argv],
      {
        env: {
          ...process.env,
          [OUT_ENV]: out,
          [DIST_ENV]: `${pathToFileURL(dist).href}/`,
        },
        stdio: ['ignore', 'ignore', 'inherit'],
      },
    );
    const loaded = existsSync(out)
      ? [...new Set(readFileSync(out, 'utf8').split('\n').filter(Boolean))]
      : [];
    const files = loaded
      .map((url) => path.relative(dist, fileURLToPath(url)).replaceAll('\\', '/'))
      .sort();
    if (list) for (const file of files) process.stdout.write(`${file}\n`);
    process.stdout.write(`${files.length} modules\n`);
    if (result.status !== 0 && result.status !== null) {
      process.stderr.write(`note: the command exited with code ${result.status}\n`);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
