// Measures the read commands against bare Node, with no daemon and with one (P25 point 7), and
// the pipe poke's round trip. Run by hand after a build; prints a markdown table to stdout only.
//
//   node scripts/measure-speed.mjs [--colony <dir>] [--task <id>] [--goal <id>] [--runs <n>]
//   node scripts/measure-speed.mjs --console-only [--runs <n>]   (just the console; see below)
//
// What it measures (every time is a wall-clock child process, started with process.execPath on
// dist/bin.js, output discarded):
//   - bare: `node -e 0`.
//   - each read command: one warm-up run, then the median of 10 ("warm"). "Cold" is the very first
//     run of the command after this script starts (before its warm-up), measured once; run it right
//     after a build to see the first run after the build.
//   - twice: with no daemon, then with one (`daemon --detach`, stopped with `daemon stop` at the end).
//   - the fast poke: with the daemon up, 20 pokes sent over the daemon's pipe (the address in
//     <colony>/ledger/daemon.json); the round trip is the time until the daemon's one-line answer,
//     p50 and p95. This is the pipe hand-off only, NOT the poke until a `run.started` row: a row
//     needs a lane that runs, which means a real model call, and polling the ledger from here would
//     measure the polling instead. The daemon acts on a poke as soon as it has read the line.
//   - `task <id>` and `goal <id>` only when --task / --goal give an id; on the throwaway colony
//     `task <id>` is also measured on its first merge task (P19 point 9).
//   - `merge`, `merge --undo` and `daemon stop` (P19 point 9), on the throwaway colony only: a small
//     git project with MERGES finished tasks (each a commit on its own branch, handed in through a
//     run pipe), merged one by one with the daemon up, then each merge undone, then `daemon stop`
//     timed, restarting the daemon in between. The first of each series is "cold", the median of the
//     rest "warm".
//   - the console on the throwaway colony, in a pseudo-terminal: ms from start to its first frame
//     and to the folder read and drawn ("settled"), and from `q` until the process exits.
//
// Without --colony it makes a throwaway colony in the OS temp folder (`init --no-check`, with its
// own nest through the nest and colony variables) and deletes it at the end.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'dist', 'bin.js');
const RUNS = 10;
const POKES = 20;
const TARGETS = { read: 200, readDaemon: 100, help: 50 };

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

const given = arg('colony');
const nest = mkdtempSync(path.join(tmpdir(), 'measure-nest-'));
const colony = given ? path.resolve(given) : path.join(nest, 'colonies', 'measure');
const env = { ...process.env, ANTCTL_HOME: nest, ANTCTL_COLONY: colony };
for (const key of Object.keys(env)) {
  if (key === 'ANTCTL_RUN_TOKEN' || key === 'ANTCTL_PIPE') delete env[key];
  // With these the UI library draws only once, on closing, which no person's terminal has.
  if (key === 'CI' || key === 'CONTINUOUS_INTEGRATION') delete env[key];
}

/** One timed run of `args` through the real entry, in ms; `argv` empty means bare Node. */
function time(args) {
  // MEASURE_PROF=<dir>: every command run also writes a CPU profile there (node --cpu-prof).
  const prof = process.env.MEASURE_PROF
    ? [`--cpu-prof`, `--cpu-prof-dir=${process.env.MEASURE_PROF}`]
    : [];
  const argv = args === undefined ? ['-e', '0'] : [...prof, bin, ...args];
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, argv, { env, stdio: 'ignore', windowsHide: true });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { ms, status: result.status };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const commands = [
  { name: '--version', args: ['--version'], help: true },
  { name: '--help', args: ['--help'], help: true },
  { name: 'status', args: ['status'] },
  { name: 'inbox', args: ['inbox'] },
  { name: 'stats', args: ['stats'] },
  { name: 'outputs', args: ['outputs'] },
  ...(arg('task') ? [{ name: 'task <id>', args: ['task', arg('task')] }] : []),
  ...(arg('goal') ? [{ name: 'goal <id>', args: ['goal', arg('goal')] }] : []),
  { name: 'flow list', args: ['flow', 'list'] },
  { name: 'project list', args: ['project', 'list'] },
];

/** Cold (the first run) and warm median for bare Node and every command. */
function round() {
  const out = new Map();
  const bare = [];
  const bareCold = time(undefined).ms;
  time(undefined);
  for (let i = 0; i < RUNS; i += 1) bare.push(time(undefined).ms);
  out.set('bare node', { cold: bareCold, warm: median(bare), status: 0 });
  for (const one of commands) {
    const cold = time(one.args);
    time(one.args);
    const warm = [];
    for (let i = 0; i < RUNS; i += 1) warm.push(time(one.args).ms);
    out.set(one.name, { cold: cold.ms, warm: median(warm), status: cold.status });
  }
  return out;
}

function pokeTimes(address) {
  return new Promise((resolve) => {
    const times = [];
    const next = () => {
      if (times.length >= POKES) return resolve(times);
      const started = process.hrtime.bigint();
      const socket = net.createConnection(address, () => {
        socket.write(`${JSON.stringify({ v: 2, type: 'poke' })}\n`);
      });
      let settled = false;
      const done = (ok) => {
        // Destroying the socket fires `close`: only the first event counts.
        if (settled) return;
        settled = true;
        socket.destroy();
        if (ok) times.push(Number(process.hrtime.bigint() - started) / 1e6);
        else return resolve(times);
        setTimeout(next, 20);
      };
      socket.once('data', () => done(true));
      socket.once('error', () => done(false));
      socket.once('close', () => done(false));
    };
    next();
  });
}

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', windowsHide: true });
}

const MERGES = 6;
let repoDir;
const dist = (file) => import(pathToFileURL(path.join(root, 'dist', file)).href);
function git(cwd, ...args) {
  const r = spawnSync(
    'git',
    [
      '-c',
      'user.name=Measure',
      '-c',
      'user.email=m@example.com',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A small git project and MERGES tasks, each handed in a commit on its own branch; their ids. */
async function setUpMerges() {
  const repo = mkdtempSync(path.join(tmpdir(), 'measure-repo-'));
  repoDir = repo;
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--quiet', '-b', 'main');
  for (let i = 0; i < 20; i += 1) writeFileSync(path.join(repo, `f${i}.txt`), `file ${i}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '--quiet', '-m', 'start');
  const commits = [];
  for (let i = 0; i < MERGES; i += 1) {
    git(repo, 'checkout', '--quiet', '-b', `feat${i}`, 'main');
    writeFileSync(path.join(repo, `f${i}.txt`), `changed ${i}\n`);
    git(repo, 'commit', '--quiet', '-am', `feature ${i}`);
    commits.push({ branch: `feat${i}`, sha: git(repo, 'rev-parse', 'HEAD') });
  }
  git(repo, 'checkout', '--quiet', 'main');
  const must = (args, more = {}) => {
    const r = spawnSync(process.execPath, [bin, ...args], {
      env: { ...env, ...more },
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stderr || r.stdout}`);
    return r.stdout;
  };
  // Not spawnSync: this process serves the run's pipe meanwhile.
  const mustAsync = (args, more) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bin, ...args], {
        env: { ...env, ...more },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`${args.join(' ')}: ${err}`)),
      );
    });
  must(['create', 'person', 'ana', '--lane', 'claude-code/haiku', '--everywhere']);
  must(['project', 'add', 'shop', repo]);
  const goal = must(['goal', 'add', 'ship it', '--project', 'shop']).split('\n')[0];
  const { openLedger } = await dist('ledger/ledger.js');
  const { ledgerFile } = await dist('home/home.js');
  const { coreCaller } = await dist('cli/caller.js');
  const { tokenForTurn } = await dist('runs/token.js');
  const { PipeServer } = await dist('pipe/server.js');
  const { endTask } = await dist('runs/end.js');
  const { RUN_TOKEN_ENV, PIPE_ENV } = await dist('name.js');
  const ledger = await openLedger(ledgerFile(colony), { caller: coreCaller() });
  const tasks = [];
  try {
    for (const one of commits) {
      const task = JSON.parse(
        must([
          'assign',
          'ana',
          '--goal',
          goal.slice(-8),
          '--task',
          `make ${one.branch}`,
          '--done-when',
          'merged',
          '--json',
        ]),
      ).id;
      const started = await ledger.startRun({
        kind: 'task',
        lane: 'claude-code/haiku',
        why: 'measure',
        effort: 'low',
        agent: 'person:ana',
        task,
      });
      const identity = { run: started.id, task, runKind: 'task', turn: 1, agent: 'person:ana' };
      const { token } = await tokenForTurn(ledger, identity);
      const server = await PipeServer.start({ ledger });
      try {
        server.open(token, identity);
        await mustAsync(
          [
            'report',
            '--status',
            'done',
            '--summary',
            'made it',
            '--outputs',
            `commit ${one.branch} ${one.sha}`,
            '--unsure',
            'none',
            '--next',
            'none',
          ],
          { [RUN_TOKEN_ENV]: token, [PIPE_ENV]: server.address },
        );
      } finally {
        await server.stop();
      }
      const row = await ledger.run(started.id);
      const reported = await ledger.report(started.id);
      const state = await endTask(ledger, row, 'report', {
        report: reported ? { status: 'done', outputs: reported.outputs } : undefined,
        interruptionsInARow: 2,
      });
      await ledger.endRun(started.id, { reason: 'report', ...(state ? { task: state } : {}) });
      tasks.push(task);
    }
  } finally {
    await ledger.close();
  }
  return tasks;
}

/** The first run is "cold", the median of the rest "warm". */
function series(name, items, makeArgs) {
  const runs = items.map((item) => time(makeArgs(item)));
  return {
    name,
    cold: runs[0].ms,
    warm: median(runs.slice(1).map((r) => r.ms)),
    status: runs[0].status,
  };
}

/** The UI in a pseudo-terminal: ms to the first frame and to settled, and `q` to exit. */
async function consoleTimes() {
  const pty = await import('@lydell/node-pty');
  const started = performance.now();
  const term = pty.spawn(process.execPath, [bin, 'ui'], {
    name: 'xterm-256color',
    cols: 120,
    rows: 40,
    cwd: repoDir,
    env: { ...env, TERM: 'xterm-256color' },
  });
  let text = '';
  let first;
  let settled;
  let exitedAt;
  let closedAt;
  let quitAt;
  term.onData((d) => {
    text += d;
    const now = performance.now();
    // The frame's own words: its title, then the first full view (its bottom bar, or the first screen).
    // What it prints after `q` is no view.
    if (quitAt === undefined) {
      // A word in two colours has their codes inside it.
      const plain = stripVTControlCharacters(text);
      if (first === undefined && /antctl/.test(plain)) first = now - started;
      if (settled === undefined && /select|Nothing has run in this folder yet/.test(plain))
        settled = now - started;
    }
    if (closedAt === undefined && quitAt !== undefined && /UI closed/.test(text)) closedAt = now;
  });
  const done = new Promise((resolve) =>
    term.onExit(() => {
      exitedAt = performance.now();
      resolve();
    }),
  );
  // Wait for the first full view, then let it idle a second before quitting.
  while (settled === undefined && performance.now() - started < 40000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  quitAt = performance.now();
  term.write('q');
  await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 40000))]);
  if (exitedAt === undefined) term.kill();
  return {
    first,
    settled,
    closed: closedAt === undefined ? undefined : closedAt - quitAt,
    quit: exitedAt === undefined ? undefined : exitedAt - quitAt,
  };
}

const extras = [];
let consoleResult;
async function extraRound() {
  const tasks = await setUpMerges();
  extras.push(series('task <id>', Array(RUNS + 1).fill(tasks[0]), (id) => ['task', id]));
  extras.push(series('merge', tasks, (id) => ['merge', id.slice(-8)]));
  extras.push(series('merge --undo', tasks, (id) => ['merge', id.slice(-8), '--undo']));
  const stops = [];
  for (let i = 0; i < 4; i += 1) {
    stops.push(time(['daemon', 'stop']));
    run(['daemon', '--detach']);
  }
  extras.push({
    name: 'daemon stop',
    cold: stops[0].ms,
    warm: median(stops.slice(1).map((r) => r.ms)),
    status: stops[0].status,
  });
  consoleResult = await consoleTimes().catch((error) => ({ error: String(error) }));
}

// --console-only [--runs n] (P28): just the console, n times (default 5; the first is cold, the
// median of the rest warm). With ANTCTL_CONSOLE_UNBUNDLED=1 in the environment it loads the console
// file by file, to compare with the bundle.
if (process.argv.includes('--console-only')) {
  const count = Number(arg('runs') ?? 5);
  try {
    const init = run(['init', '--no-check']);
    if (init.status !== 0) throw new Error(`init failed: ${init.stderr || init.stdout}`);
    repoDir = mkdtempSync(path.join(tmpdir(), 'measure-repo-'));
    git(repoDir, 'init', '--quiet', '-b', 'main');
    const results = [];
    for (let i = 0; i < count; i += 1) {
      results.push(await consoleTimes());
      // Each one that never shows costs the whole wait: one is enough to know.
      if (results.at(-1).settled === undefined) {
        console.error(`the UI's first full view never showed (run ${i + 1} of ${count})`);
        process.exitCode = 1;
        break;
      }
    }
    const col = (key) => results.map((r) => r[key]).filter((v) => v !== undefined);
    const f = (n) => (n === undefined ? 'n/a' : n.toFixed(0));
    console.log(`Console, ${count} runs (first cold, the rest warm median), ms:`);
    for (const key of ['first', 'settled', 'closed']) {
      const all = col(key);
      console.log(
        `${key}: cold ${f(all[0])}, warm ${f(all.length > 1 ? median(all.slice(1)) : undefined)} (all: ${all.map(f).join(', ')})`,
      );
    }
  } finally {
    run(['daemon', 'stop']);
    rmSync(nest, { recursive: true, force: true });
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  }
  process.exit(process.exitCode ?? 0);
}
let without;
let withDaemon;
let pokes = [];
let note = '';
try {
  if (!given) {
    const init = run(['init', '--no-check']);
    if (init.status !== 0) throw new Error(`init failed: ${init.stderr || init.stdout}`);
  }
  without = round();
  const started = run(['daemon', '--detach']);
  if (started.status !== 0)
    throw new Error(`daemon --detach failed: ${started.stderr || started.stdout}`);
  try {
    withDaemon = round();
    const file = JSON.parse(readFileSync(path.join(colony, 'ledger', 'daemon.json'), 'utf8'));
    pokes = await pokeTimes(file.pipe);
    if (!given) await extraRound();
  } catch (error) {
    note = `with-daemon round incomplete: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    run(['daemon', 'stop']);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(nest, { recursive: true, force: true });
  if (repoDir) rmSync(repoDir, { recursive: true, force: true });
}

if (without) {
  const bareNo = without.get('bare node').warm;
  const bareWith = withDaemon?.get('bare node').warm ?? bareNo;
  const f = (n) => (n === undefined ? 'n/a' : n.toFixed(0));
  const over = (n, bare) => (n === undefined ? 'n/a' : `+${(n - bare).toFixed(0)}`);
  console.log(`Warm = median of ${RUNS} after one warm-up; cold = the first run, once.`);
  console.log(
    `Targets: reads +${TARGETS.read} ms over bare Node with no daemon, +${TARGETS.readDaemon} ms with one, help +${TARGETS.help} ms.\n`,
  );
  console.log(
    '| command | no daemon (ms) | cold, no daemon (ms) | with daemon (ms) | cold, with daemon (ms) | over bare, no daemon | over bare, with daemon | target |',
  );
  console.log('|---|---|---|---|---|---|---|---|');
  for (const [name, a] of without) {
    const b = withDaemon?.get(name);
    const bare = name === 'bare node';
    const help = commands.find((c) => c.name === name)?.help;
    const target = bare
      ? ''
      : help
        ? `+${TARGETS.help}`
        : `+${TARGETS.read} / +${TARGETS.readDaemon}`;
    console.log(
      `| ${name} | ${f(a.warm)} | ${f(a.cold)} | ${f(b?.warm)} | ${f(b?.cold)} | ${bare ? '' : over(a.warm, bareNo)} | ${bare ? '' : over(b?.warm, bareWith)} | ${target} |`,
    );
  }
  if (extras.length > 0) {
    console.log(
      '\n| command (daemon up) | warm median (ms) | cold, first run (ms) | target (ms) |',
    );
    console.log('|---|---|---|---|');
    const goals = { 'task <id>': '300', merge: '2000', 'merge --undo': '2000' };
    for (const e of extras)
      console.log(`| ${e.name} | ${f(e.warm)} | ${f(e.cold)} | ${goals[e.name] ?? ''} |`);
  }
  if (consoleResult) {
    console.log(
      consoleResult.error
        ? `\nConsole: ${consoleResult.error}`
        : `\nConsole (pseudo-terminal): first output ${f(consoleResult.first)} ms, settled ${f(consoleResult.settled)} ms (target 2000), quit: closing line after q ${f(consoleResult.closed)} ms, process exit after q ${f(consoleResult.quit)} ms (about 1100 of it is the pseudo-terminal closing, as for a bare node -e 0) (target 2000).`,
    );
  }
  if (pokes.length > 0) {
    console.log(
      `\nFast poke, pipe round trip (poke sent until the daemon's answer; not until a run.started row, which needs a lane that runs a model), ${pokes.length} pokes: p50 ${percentile(pokes, 50).toFixed(1)} ms, p95 ${percentile(pokes, 95).toFixed(1)} ms (target 50 ms).`,
    );
  }
  if (note) console.log(`\n${note}`);
  const failed = [...without].filter(([, v]) => v.status !== 0 && v.status !== undefined);
  if (failed.length > 0) {
    console.log(`\nExit code not 0 for: ${failed.map(([k]) => k).join(', ')} (timed anyway).`);
  }
}
