// The Herdr probe (P07 point 0.2): checks, against a scratch core of its own, what the terminal-
// manager runtime assumes of Herdr. Your own core is only read (`hc server status`, `hc ls`), before
// and after, and the probe stops if the scratch core turns out to be yours. It needs the real `hc`
// on the PATH, and starts and stops only the scratch core.
//
// It checks: a program in a terminal with the pane control variables removed still reaches the core;
// whether `hc connect` starts a stopped core; that a terminal started with `no_parent` outlives the
// terminal its caller ran in (and one without it doesn't); that a program's stdin is the terminal's
// keyboard; that `terminal.kill` ends the program's whole tree; and the OSC 7501 report's form.
//
// Usage: node scripts/probe-herdr.mjs    (prints one JSON object with each finding)
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const CONTROL = ['HC_TERMINAL_SOCKET', 'HC_TERMINAL_ID', 'HC_SCOPE'];
const plain = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !CONTROL.includes(name.toUpperCase())),
);
const scratchDir = mkdtempSync(path.join(tmpdir(), 'antctl-herdr-probe-'));
const scratch = {
  ...plain,
  HC_SESSION: `antctl-probe-${randomBytes(4).toString('hex')}`,
  XDG_CONFIG_HOME: path.join(scratchDir, 'config'),
  XDG_STATE_HOME: path.join(scratchDir, 'state'),
  XDG_DATA_HOME: path.join(scratchDir, 'data'),
  XDG_RUNTIME_DIR: path.join(scratchDir, 'run'),
};
const findings = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `hc <args>` as JSON, or its error. */
function hc(args, env) {
  try {
    return JSON.parse(
      execFileSync('hc', [...args, '--json'], {
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      }),
    );
  } catch (error) {
    try {
      return JSON.parse(String(error.stderr || error.stdout));
    } catch {
      return { error: { kind: 'failed', message: String(error.message) } };
    }
  }
}

/** One `hc connect` for the scratch core. */
function connect(env) {
  const child = spawn('hc', ['connect'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const waiting = new Map();
  let id = 1;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  return {
    call: (method, params = {}) =>
      new Promise((resolve) => {
        const n = id++;
        waiting.set(n, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
        setTimeout(() => resolve({ error: { kind: 'timeout' } }), 15_000);
      }),
    close: () => child.stdin.end(),
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const yours = hc(['server', 'status'], plain);
const yourBefore = hc(['ls', '--all'], plain).terminals?.map((t) => t.address) ?? [];
findings.reachesCoreWithoutControlVariables = yours.error
  ? `no core of yours runs: ${yours.error.message}`
  : true;

hc(['server', 'start'], scratch);
const status = hc(['server', 'status'], scratch);
if (status.error || (yours.core && status.core?.id === yours.core.id)) {
  console.log(
    JSON.stringify({ stopped: 'the scratch core is missing or is yours', status }, null, 2),
  );
  process.exit(1);
}
const api = connect(scratch);
await api.call('hello', { generation: 1 });
const node = process.execPath;

// The OSC 7501 report: `state` and `app`.
const osc = await api.call('terminal.run', {
  argv: [
    node,
    '-e',
    "process.stdout.write('\\x1b]7501;state=working:app=antctl\\x1b\\\\'); setInterval(() => {}, 1000)",
  ],
  name: 'probe-osc',
  no_parent: true,
  no_notify: true,
});
await sleep(1_500);
findings.osc7501 =
  (await api.call('terminal.get', { terminal: osc.result.address })).result?.status ?? null;
await api.call('terminal.kill', { terminal: osc.result.address });

// The keyboard: a line sent to the terminal reaches the program's stdin.
const typed = path.join(scratchDir, 'typed.txt');
const keyboard = await api.call('terminal.run', {
  argv: [
    node,
    '-e',
    `process.stdin.on('data', (d) => require('fs').appendFileSync(${JSON.stringify(typed)}, d))`,
  ],
  name: 'probe-keys',
  no_parent: true,
  no_notify: true,
});
await sleep(1_000);
await api.call('terminal.send', { terminal: keyboard.result.address, text: 'take' });
await sleep(5_000);
findings.stdinIsKeyboard = existsSync(typed) && readFileSync(typed, 'utf8').includes('take');
await api.call('terminal.kill', { terminal: keyboard.result.address });

// The whole tree: a grandchild goes with `terminal.kill`.
const tree = await api.call('terminal.run', {
  argv: [
    node,
    '-e',
    "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); console.log('grandchild ' + c.pid); setInterval(() => {}, 1000);",
  ],
  name: 'probe-tree',
  no_parent: true,
  no_notify: true,
});
await sleep(1_500);
const screen =
  (await api.call('terminal.read', { terminal: tree.result.address, lines: 50 })).result?.text ??
  '';
const grandchild = Number(/grandchild (\d+)/.exec(screen)?.[1] ?? 0);
await api.call('terminal.kill', { terminal: tree.result.address });
await sleep(2_000);
findings.killEndsTree =
  grandchild > 0 ? !alive(grandchild) : `no grandchild pid on screen: ${screen.slice(0, 200)}`;

// no_parent: a terminal started from inside another outlives it; one with a parent doesn't.
const starter = await api.call('terminal.run', {
  argv: [
    node,
    '-e',
    [
      "const { execFileSync } = require('child_process');",
      "execFileSync('hc', ['run', '--bg', '--no-parent', '--no-notify', '--name', 'probe-orphan', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)']);",
      "execFileSync('hc', ['run', '--bg', '--no-notify', '--name', 'probe-child', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)']);",
      "console.log('started both'); setInterval(() => {}, 1000);",
    ].join(' '),
  ],
  name: 'probe-starter',
  no_parent: true,
  no_notify: true,
});
await sleep(5_000);
await api.call('terminal.kill', { terminal: starter.result.address });
await sleep(3_000);
const orphan = (await api.call('terminal.get', { terminal: 'probe-orphan' })).result;
const child = (await api.call('terminal.get', { terminal: 'probe-child' })).result;
findings.noParentOutlivesCaller = {
  noParent: orphan?.state ?? 'missing',
  withParent: child?.state ?? 'missing',
};
for (const name of ['probe-orphan', 'probe-child'])
  await api.call('terminal.kill', { terminal: name });
api.close();

// Whether `hc connect` starts a stopped core.
hc(['server', 'stop'], scratch);
const again = connect(scratch);
const hello = await again.call('hello', { generation: 1 });
again.close();
findings.connectStartsStoppedCore = hello.result
  ? true
  : `no: ${JSON.stringify(hello.error ?? hello)}`;
hc(['server', 'stop'], scratch);

const yourAfter = hc(['ls', '--all'], plain).terminals ?? [];
// None of the probe's terminals landed in your core.
findings.yourCoreUnchanged = yourAfter
  .filter((t) => !yourBefore.includes(t.address))
  .every((t) => !String(t.name ?? '').startsWith('probe-'));
rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5 });
console.log(JSON.stringify(findings, null, 2));
