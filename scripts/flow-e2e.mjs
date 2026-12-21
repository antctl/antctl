// The end-to-end run of the first flow engine (P26 point 14). By hand, after a build; it calls a
// model a few times (Haiku, a few cents).
//
//   node scripts/flow-e2e.mjs [--keep]
//
// It makes a throwaway nest and colony and a throwaway git repo (added as a project) in the OS temp
// folder, starts the daemon, runs four small flows, and checks each flow run's entries against what
// they must be: the steps in order, each answer and where it came from. Every answer path is hit:
//   model     a Haiku step answers yes; a cmd step passes; a cmd step fails (routed by `exit`)
//   loop      a cmd step fails back to the first step until `loop.max`, then `loop.then` applies
//   timeout   a `you` step nobody answers: its timeout writes the answer `no`
//   you       a `you` step the script answers with `flow answer`
// It prints PASS or FAIL per check, a summary and the total cost, stops the daemon and deletes
// the folders at the end (always), and exits 1 if any check failed. `--keep` keeps the folders.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const bin = path.join(root, Object.values(pkg.bin)[0]);
const COMMAND = Object.keys(pkg.bin)[0];
const KEEP = process.argv.includes('--keep');

const base = mkdtempSync(path.join(tmpdir(), 'flow-e2e-'));
const nest = path.join(base, 'nest');
const colony = path.join(nest, 'colonies', 'e2e');
const repo = path.join(base, 'repo');
const flowsDir = path.join(base, 'flow-files');
const env = { ...process.env, ANTCTL_HOME: nest, ANTCTL_COLONY: colony };
for (const key of Object.keys(env)) {
  if (key === 'ANTCTL_RUN_TOKEN' || key === 'ANTCTL_PIPE') delete env[key];
}

/** One call of the command; stdout and stderr as text. */
function ant(args, { timeoutMs = 120_000 } = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    env,
    cwd: base,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** The last JSON object in a command's output, or undefined. */
function jsonOf(result) {
  const lines = result.stdout.split('\n').filter((line) => line.trim().startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // not a whole JSON line
    }
  }
  return undefined;
}

function git(args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n        ${detail}` : ''}`);
  return ok;
}

// ---------------------------------------------------------------------------------------------
// The four flows. Only `ask` calls a model.

const FLOWS = {
  'e2e-model': `# A model step, a cmd step that passes, a cmd step that fails.
name = "e2e-model"

[[step]]
id = "ask"
who = "claude-code/haiku"
does = "This is a test of the harness. Answer yes."
tools = "none"
base = "slim"
answers = ["yes", "no"]
next = { yes = "pass-step", no = "end" }

[[step]]
id = "pass-step"
cmd = 'node -e "process.exit(0)"'
next = { pass = "fail-step", fail = "end" }

[[step]]
id = "fail-step"
cmd = 'node -e "process.exit(1)"'
next = { pass = "end", fail = "end" }
`,
  'e2e-loop': `# A cmd step fails back to the first step until loop.max, then loop.then applies.
name = "e2e-loop"

[[step]]
id = "first"
cmd = 'node -e "process.exit(0)"'

[[step]]
id = "again"
cmd = 'node -e "process.exit(1)"'
next = { pass = "end", fail = "first" }
loop = { max = 2, then = "end" }
`,
  'e2e-timeout': `# A you step nobody answers: the timeout answers no after 5 seconds.
name = "e2e-timeout"

[[step]]
id = "ask-you"
who = "you"
does = "Say yes or no."
answers = ["yes", "no"]
next = { yes = "end", no = "after" }
timeout = { after = "5s", then = "no" }

[[step]]
id = "after"
cmd = 'node -e "process.exit(0)"'
`,
  'e2e-you': `# A you step the script answers.
name = "e2e-you"

[[step]]
id = "confirm"
who = "you"
does = "Confirm to go on."
answers = ["yes", "no"]
next = { yes = "after", no = "end" }

[[step]]
id = "after"
cmd = 'node -e "process.exit(0)"'
`,
};

/** What each flow run's entries must be, in order: step, answer, and where the answer came from. */
const EXPECTED = {
  'e2e-model': [
    ['ask', 'yes', 'report'],
    ['pass-step', 'pass', 'exit'],
    ['fail-step', 'fail', 'exit'],
  ],
  'e2e-loop': [
    ['first', 'pass', 'exit'],
    ['again', 'fail', 'exit'],
    ['first', 'pass', 'exit'],
    ['again', 'fail', 'exit'],
    ['first', 'pass', 'exit'],
    ['again', 'fail', 'exit'],
  ],
  'e2e-timeout': [
    ['ask-you', 'no', 'timeout'],
    ['after', 'pass', 'exit'],
  ],
  'e2e-you': [
    ['confirm', 'yes', 'report'],
    ['after', 'pass', 'exit'],
  ],
};

const costs = [];

/** Starts a flow run and returns its id, or undefined (the check is recorded). */
function start(name) {
  const started = ant([
    'flow',
    'start',
    name,
    '--input',
    'end-to-end test',
    '--project',
    'e2e',
    '--json',
  ]);
  const data = jsonOf(started);
  if (
    !check(
      `${name}: flow start`,
      started.status === 0 && data?.run,
      started.stdout + started.stderr,
    )
  ) {
    return undefined;
  }
  return data.run;
}

/** Waits for the run to end (5 minutes at most) and checks its entries against the expected ones. */
function finish(name, run) {
  const waited = ant(['flow', 'wait', run, '--until', 'done', '--timeout', '5m', '--json'], {
    timeoutMs: 6 * 60_000,
  });
  const outcome = jsonOf(waited);
  check(
    `${name}: ended (flow wait --until done)`,
    waited.status === 0 && outcome?.outcome === 'done',
    `outcome ${outcome?.outcome ?? 'none'}, state ${outcome?.state ?? '?'}, why ${outcome?.why ?? '?'}`,
  );
  const shown = ant(['flow', 'show', run, '--json']);
  const view = jsonOf(shown);
  if (!check(`${name}: flow show`, shown.status === 0 && Array.isArray(view?.entries))) return;
  const actual = view.entries.map((one) => [one.step, one.answer, one.source]);
  const wanted = EXPECTED[name];
  check(
    `${name}: entries ${wanted.map((one) => `${one[0]}=${one[1]}`).join(', ')}`,
    JSON.stringify(actual) === JSON.stringify(wanted),
    `got ${actual.map((one) => `${one[0]}=${one[1]}(${one[2]})`).join(', ')}`,
  );
  check(
    `${name}: flow run ended, none held`,
    view.state === 'ended',
    `state ${view.state} (${view.why})`,
  );
  check(
    `${name}: every entry's task is finished`,
    view.entries.every((one) => one.waiting === null),
    view.entries
      .filter((one) => one.waiting !== null)
      .map((one) => `${one.step}: ${one.waiting}`)
      .join('; '),
  );
  costs.push({ name, cost: view.cost });
}

let daemonUp = false;
try {
  // A throwaway git repo as the project's folder.
  mkdirSync(repo, { recursive: true });
  mkdirSync(flowsDir, { recursive: true });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'e2e@example.invalid']);
  git(['config', 'user.name', 'e2e']);
  writeFileSync(path.join(repo, 'README.md'), '# e2e\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'start']);

  const init = ant(['init', '--no-check'], { timeoutMs: 180_000 });
  if (!check('init --no-check', init.status === 0, init.stdout + init.stderr))
    throw new Error('no colony');
  const added = ant(['project', 'add', 'e2e', repo]);
  if (!check('project add', added.status === 0, added.stdout + added.stderr))
    throw new Error('no project');
  const daemon = ant(['daemon', '--detach']);
  daemonUp = daemon.status === 0;
  if (!check('daemon --detach', daemonUp, daemon.stdout + daemon.stderr))
    throw new Error('no daemon');

  for (const [name, source] of Object.entries(FLOWS)) {
    const file = path.join(flowsDir, `${name}.toml`);
    writeFileSync(file, source);
    const created = ant(['create', 'flow', name, '-f', file, '--json']);
    const made = jsonOf(created);
    check(
      `${name}: create flow, no errors`,
      created.status === 0 && made?.errors === 0,
      created.stdout + created.stderr,
    );
  }

  // Model answer, cmd pass, cmd fail.
  const model = start('e2e-model');
  if (model) finish('e2e-model', model);

  // A loop that reaches loop.max.
  const loop = start('e2e-loop');
  if (loop) finish('e2e-loop', loop);

  // A timeout of a you step.
  const timeout = start('e2e-timeout');
  if (timeout) finish('e2e-timeout', timeout);

  // A you step answered by this script.
  const you = start('e2e-you');
  if (you) {
    const waiting = ant(['flow', 'wait', you, '--until', 'you', '--timeout', '2m', '--json'], {
      timeoutMs: 3 * 60_000,
    });
    const got = jsonOf(waiting);
    check(
      'e2e-you: the run waits for you',
      waiting.status === 0 && got?.outcome === 'you',
      `outcome ${got?.outcome ?? 'none'}`,
    );
    const answered = ant(['flow', 'answer', you, 'yes', '--json']);
    check('e2e-you: flow answer yes', answered.status === 0, answered.stdout + answered.stderr);
    finish('e2e-you', you);
  }
} catch (error) {
  console.log(`stopped early: ${error instanceof Error ? error.message : String(error)}`);
  failed += 1;
} finally {
  if (daemonUp) {
    const stopped = ant(['daemon', 'stop']);
    console.log(`daemon stop: exit ${stopped.status}`);
  }
  if (KEEP) console.log(`kept ${base}`);
  else rmSync(base, { recursive: true, force: true });
}

console.log('');
for (const one of costs) console.log(`cost  ${one.name}: ${one.cost}`);
const dollars = costs
  .map((one) => /\$([0-9.]+)/.exec(one.cost))
  .filter(Boolean)
  .reduce((sum, match) => sum + Number(match[1]), 0);
console.log(`total cost: $${dollars.toFixed(4)} (${COMMAND} flow show)`);
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
