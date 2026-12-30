// P28 point 5 (P20 phase 5): the module count per command is the speed gate. Timings are noisy and
// live in speed.test.ts (advisory); the number of files a command loads isn't, so it can fail the
// suite. Each command runs through the built entry with a loader hook that records every module
// it loads, in a fresh colony. A command over its budget loads more than it should: lazy-load
// the new import, or (a real need) raise the budget here with a reason.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { ENV_PREFIX, NEST_ENV } from '../src/name.js';
import { BIN, REPO_DIR, envWith, keepMadeForFile, tempDir, withoutAgentTools } from './helpers.js';

const DIST = path.join(REPO_DIR, 'dist');
const BUNDLE = path.join(DIST, 'ui', 'bundle.js');
const COLONY_ENV = `${ENV_PREFIX}COLONY`;

let work = '';
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  work = tempDir();

  const hooks = path.join(work, 'hooks.mjs');
  writeFileSync(
    hooks,
    `import { appendFileSync } from 'node:fs';
export async function load(url, context, next) {
  appendFileSync(process.env.IMPORT_GRAPH_OUT, url + '\\n');
  return next(url, context);
}
`,
  );
  writeFileSync(
    path.join(work, 'register.mjs'),
    `import { register } from 'node:module';
register(${JSON.stringify(pathToFileURL(hooks).href)});
`,
  );
  const nest = path.join(work, 'nest');
  mkdirSync(nest);
  env = withoutAgentTools(
    envWith({
      [NEST_ENV]: nest,
      [COLONY_ENV]: path.join(nest, 'colonies', 'graph'),
      IMPORT_GRAPH_OUT: '',
    }),
  );
  keepMadeForFile();
  for (const key of Object.keys(env)) {
    if (/RUN_TOKEN$|_PIPE$/.test(key)) delete env[key];
    // The budgets are a plain shell's: a suite run from inside an agent tool must not look like a
    // session (which opens the ledger for the banner and the viewer).
    if (
      /^(CLAUDE|CODEX_|GEMINI_CLI$|OPENCODE$|CURSOR_AGENT$|AI_AGENT$|HC_TERMINAL_ID$)/.test(key)
    ) {
      delete env[key];
    }
  }
  const init = spawnSync(process.execPath, [BIN, 'init', '--no-check'], {
    env,
    encoding: 'utf8',
  });
  if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
}, 60_000);

/** The file URLs `antctl <args>` loads (Node's own modules aren't counted), and its exit code. */
function loaded(args: string[]): { urls: string[]; code: number | null } {
  const out = path.join(work, `loaded-${Math.random().toString(36).slice(2)}.txt`);
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(path.join(work, 'register.mjs')).href, BIN, ...args],
    { env: { ...env, IMPORT_GRAPH_OUT: out }, encoding: 'utf8' },
  );
  const urls = existsSync(out)
    ? readFileSync(out, 'utf8')
        .split('\n')
        .filter((url) => url.startsWith('file:'))
        .filter((url) => !url.startsWith(pathToFileURL(work).href))
    : [];
  return { urls, code: result.status };
}

// Today's count of file modules (2026-12-16, Windows, Node 24) plus a margin of about 10%, at least 3 modules.
const BUDGETS: { name: string; args: string[]; today: number; budget: number }[] = [
  { name: '--help', args: ['--help'], today: 5, budget: 8 },
  { name: '--version', args: ['--version'], today: 4, budget: 7 },
  // P58: it says that a settings file has a key nothing reads.
  // The tools' names come from their adapters: one module more in each command that shows them.
  { name: 'status', args: ['status'], today: 143, budget: 146 },
  // Folder comparison, units of time and event names are small files of their own, shared by all; what an
  // open request asks, and the command that answers it, is one too.
  { name: 'inbox', args: ['inbox'], today: 71, budget: 74 },
  // P92 and P93: the card of a finished job, how it ended, its early check and a start that failed are four
  // small files, also in `wait` and `doctor`.
  { name: 'task <id>', args: ['task', 'abcd1234'], today: 134, budget: 137 },
  // P57: it says when a helper looks odd, from what the helper's run is doing.
  { name: 'wait', args: ['wait'], today: 132, budget: 135 },
  {
    name: 'assign',
    args: ['assign', 'ana', '--task', 'x', '--done-when', 'y'],
    // P92: a model you capped, a plan's paid use and what similar jobs took are a file each.
    today: 161,
    budget: 164,
  },
  // P58: it checks the settings files for keys nothing reads, and hand-written limits. P74: it checks
  // flows written as scripts too. The groups of equal models read a model's version from its name.
  { name: 'doctor', args: ['doctor'], today: 211, budget: 214 },
  // The bundle counts as one module, so the UI's whole path is small.
  { name: 'ui (entry)', args: ['ui'], today: 56, budget: 59 },
];

describe('the import graph per command (P28 point 5)', () => {
  for (const one of BUDGETS) {
    it(`${one.name} loads at most ${one.budget} modules`, () => {
      const { urls } = loaded(one.args);
      const count = new Set(urls).size;
      console.log(
        `import graph: ${one.name}: ${count} modules (today ${one.today}, budget ${one.budget})`,
      );
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(one.budget);
    });
  }

  it('the UI path loads its bundle as one module, not the UI library file by file', () => {
    if (!existsSync(BUNDLE)) throw new Error('dist/ui/bundle.js missing: run pnpm build');
    const { urls } = loaded(['ui']);
    const bundle = pathToFileURL(BUNDLE).href;
    expect(urls).toContain(bundle);
    expect(urls.filter((url) => /node_modules\/(ink|react)\//.test(url))).toEqual([]);
    expect(urls.filter((url) => url.startsWith(pathToFileURL(path.join(DIST, 'ui')).href))).toEqual(
      [bundle],
    );
  });

  it('the thin read paths never load the UI or its UI library', () => {
    for (const args of [['--help'], ['status'], ['inbox']]) {
      const { urls } = loaded(args);
      expect(
        urls.filter((url) =>
          /node_modules\/(ink|react)\/|\/dist\/console\/(bundle|open|app)\.js$/.test(url),
        ),
      ).toEqual([]);
    }
  });
});
