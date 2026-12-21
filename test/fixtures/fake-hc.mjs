// A fake Herdr `hc` for the terminal-manager tests (P07 point 0.10). Its state folder comes from
// FAKE_HC_STATE. Commands:
//   core <state> [--parent <pid>] [--generation <n>]   the fake core: holds terminals, listens on a
//       local pipe named in <state>/core.json, and ends with its terminals when <pid> is gone;
//   connect               the API over stdin/stdout, relayed to the core, one JSON-RPC message a
//       line; with no core it prints Herdr's `unavailable` error and exits 5;
//   server status --json  the core's status, or `unavailable` (exit 5); it never starts a core;
//   --version.
// The core answers the subset antctl uses (hello, server.status, terminal.run, list, get, label,
// interrupt, kill, rm, read), plus terminal.send and terminal.keys (recorded, and typed on the
// program's stdin, its keyboard), and the cues fake.lose (the terminal's holder dies: its program
// tree goes, reason `lost`), fake.calls (every call so far) and fake.die (`connect` exits at once,
// mid-call). Each terminal's program is a real child with pipes: its stdout and stderr are the
// screen, with OSC 7501 reports read out of it into its status.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const VERSION = '0.1.23';

function stateDir() {
  const dir = process.env.FAKE_HC_STATE;
  if (!dir) {
    process.stderr.write(
      JSON.stringify({ error: { kind: 'config', message: 'FAKE_HC_STATE is not set' } }) + '\n',
    );
    process.exit(2);
  }
  return dir;
}

function coreInfo(dir) {
  const file = path.join(dir, 'core.json');
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

const unavailable = () => {
  process.stderr.write(
    `${JSON.stringify({ error: { kind: 'unavailable', message: 'the fake core is not reachable', hint: 'start it' } })}\n`,
  );
  process.exit(5);
};

/** Connects to the core, or exits as Herdr does when there's none. */
function dial(dir) {
  const info = coreInfo(dir);
  if (!info) unavailable();
  return new Promise((resolve) => {
    const socket = net.createConnection(info.address);
    socket.once('connect', () => resolve(socket));
    socket.once('error', unavailable);
  });
}

if (args[0] === '--version' || args[0] === '-V') {
  console.log(`hc ${VERSION}`);
  process.exit(0);
}

if (args[0] === 'server' && args[1] === 'status') {
  const socket = await dial(stateDir());
  socket.setEncoding('utf8');
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server.status', params: {} })}\n`,
  );
  createInterface({ input: socket }).once('line', (line) => {
    process.stdout.write(`${JSON.stringify(JSON.parse(line).result)}\n`, () => process.exit(0));
  });
} else if (args[0] === 'connect') {
  const socket = await dial(stateDir());
  socket.setEncoding('utf8');
  socket.on('close', () => process.exit(0));
  socket.on('error', () => process.exit(1));
  createInterface({ input: socket }).on('line', (line) => process.stdout.write(`${line}\n`));
  const input = createInterface({ input: process.stdin });
  input.on('line', (line) => {
    let method;
    try {
      method = JSON.parse(line).method;
    } catch {
      method = undefined;
    }
    // Dies mid-call, as a lost connection would.
    if (method === 'fake.die') process.exit(1);
    socket.write(`${line}\n`);
  });
  input.on('close', () => socket.end());
} else if (args[0] === 'core') {
  runCore(args[1], args);
} else {
  process.stderr.write(
    `${JSON.stringify({ error: { kind: 'usage', message: `fake hc: ${args.join(' ')}` } })}\n`,
  );
  process.exit(2);
}

function killTree(pid) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () =>
        resolve(),
      );
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
    resolve();
  });
}

function runCore(dir, argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const parent = Number(opt('--parent') ?? 0);
  const generation = Number(opt('--generation') ?? 1);
  const id = randomBytes(16).toString('hex');
  const started = Date.now();
  const address =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\fake-hc-${randomBytes(8).toString('hex')}`
      : path.join(dir, 'core.sock');
  /** @type {Map<string, any>} */
  const terminals = new Map();
  const calls = [];
  let next = 1;

  const view = (t) => ({
    address: t.address,
    name: t.name,
    labels: { ...t.labels },
    argv: t.argv,
    cwd: t.cwd,
    state: t.state,
    created_ms: t.created,
    pid: t.state === 'live' ? (t.child.pid ?? null) : null,
    exit_code: t.exitCode,
    reason: t.reason,
    status: t.state === 'live' ? t.status : null,
    reported: t.reported,
    parent: null,
    notify: !t.noNotify,
    screen: 'exact',
    cols: 200,
    rows: 120,
  });

  const find = (key) => {
    if (terminals.has(key)) return terminals.get(key);
    const named = [...terminals.values()].filter((t) => t.name === key);
    return named.find((t) => t.state === 'live') ?? named.at(-1);
  };

  const fail = (kind, message) => {
    const error = new Error(message);
    error.kind = kind;
    throw error;
  };

  const ended = (t) =>
    new Promise((resolve) => {
      if (t.state !== 'live') resolve();
      else t.waiters.push(resolve);
    });

  const end = async (t, reason) => {
    if (t.state !== 'live') return;
    t.ending = reason;
    if (t.child.pid !== undefined) await killTree(t.child.pid);
    await ended(t);
  };
  /* eslint-disable no-control-regex -- the escape sequence itself */

  const absorb = (t, text) => {
    // OSC 7501 reports (the Program Status Protocol) go into the status, not on the screen.
    const cleaned = text.replace(/\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g, (_, payload) => {
      const pairs = Object.fromEntries(
        payload.split(':').map((pair) => {
          const at = pair.indexOf('=');
          return [pair.slice(0, at), pair.slice(at + 1)];
        }),
      );
      if (typeof pairs.state === 'string') {
        t.reported = true;
        t.status = pairs.state === 'clear' ? null : { state: pairs.state, app: pairs.app ?? '' };
        t.statuses.push(pairs.state);
      }
      return '';
    });
    t.screen = (t.screen + cleaned).slice(-2_000_000);
  };
  /* eslint-enable no-control-regex */

  const methods = {
    hello(params) {
      if (
        params.generation !== undefined &&
        params.generation !== null &&
        params.generation !== generation
      ) {
        fail('unsupported_generation', `protocol generation ${params.generation} not supported`);
      }
      return {
        generation,
        version: VERSION,
        core: { id, name: 'fake' },
        framed: false,
        methods: Object.keys(methods),
        features: [],
      };
    },
    'server.status'() {
      const all = [...terminals.values()];
      return {
        core: { id, name: 'fake' },
        version: VERSION,
        pid: process.pid,
        uptime_ms: Date.now() - started,
        holders: [],
        live: all.filter((t) => t.state === 'live').length,
        finished: all.filter((t) => t.state !== 'live').length,
      };
    },
    'terminal.run'(params) {
      const argv = params.argv ?? [];
      const name = params.name ?? null;
      if (name !== null && !/^[a-z0-9_-]{1,32}$/.test(name))
        fail('invalid_params', `bad name ${name}`);
      if (
        name !== null &&
        [...terminals.values()].some((t) => t.name === name && t.state === 'live')
      ) {
        fail('name_taken', `a live terminal is named ${name}`);
      }
      if (argv.length === 0) fail('invalid_params', 'no argv');
      const address = `t${(next++).toString(36)}`;
      // A pane gets the core's environment, the control variables, and the call's `env` on top.
      const env = {
        ...process.env,
        FAKE_PANE_SECRET: 'pane-secret-value',
        HC_TERMINAL_SOCKET: 'fake-socket',
        HC_TERMINAL_ID: address,
        HC_SCOPE: 'fake-scope',
        ...(params.env ?? {}),
      };
      let child;
      try {
        child = spawn(argv[0], argv.slice(1), {
          cwd: params.cwd ?? process.cwd(),
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
      } catch (error) {
        fail('spawn_failed', error.message);
      }
      const t = {
        address,
        name,
        labels: { ...(params.labels ?? {}) },
        argv,
        cwd: params.cwd ?? process.cwd(),
        state: 'live',
        created: Date.now(),
        child,
        exitCode: null,
        reason: null,
        status: null,
        statuses: [],
        reported: false,
        screen: '',
        noNotify: params.no_notify === true,
        noParent: params.no_parent === true,
        env: params.env ?? {},
        waiters: [],
      };
      terminals.set(address, t);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (text) => absorb(t, text));
      child.stderr.on('data', (text) => absorb(t, text));
      child.stdin.on('error', () => undefined);
      return new Promise((resolve, reject) => {
        child.once('spawn', () => resolve(view(t)));
        child.once('error', (error) => {
          terminals.delete(address);
          const failure = new Error(error.message);
          failure.kind = 'spawn_failed';
          reject(failure);
        });
        child.once('close', (code) => {
          t.state = 'finished';
          t.exitCode = code;
          t.reason = t.ending ?? 'exited';
          t.status = null;
          for (const waiter of t.waiters.splice(0)) waiter();
        });
      });
    },
    'terminal.list'(params) {
      const want = Object.entries(params.labels ?? {});
      const terminalsNow = [...terminals.values()]
        .filter((t) => params.all === true || t.state === 'live')
        .filter((t) => want.every(([key, value]) => t.labels[key] === value))
        .map(view);
      return { terminals: terminalsNow, hidden_finished: 0, machines: [] };
    },
    'terminal.get'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      return view(t);
    },
    'terminal.label'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      for (const [key, value] of Object.entries(params.labels ?? {})) {
        if (value === '') delete t.labels[key];
        else t.labels[key] = value;
      }
      return view(t);
    },
    'terminal.interrupt'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      if (t.state !== 'live') fail('finished', `${t.address} has finished`);
      // The stop key on the keyboard; a program that ignores it goes on.
      t.child.stdin.write('\x03');
      return { outcome: 'unknown', key: 'ctrl+c' };
    },
    async 'terminal.kill'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      await end(t, 'killed');
      return view(t);
    },
    'terminal.rm'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      if (t.state === 'live') fail('live', `${t.address} is still running`);
      terminals.delete(t.address);
      return { removed: t.address };
    },
    'terminal.read'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      return { text: t.screen, complete: true };
    },
    'terminal.send'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      if (t.state !== 'live') fail('finished', `${t.address} has finished`);
      t.child.stdin.write(`${params.text ?? ''}\n`);
      return { sent: true };
    },
    'terminal.keys'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      return { sent: true };
    },
    async 'fake.lose'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      await end(t, 'lost');
      return view(t);
    },
    'fake.calls'() {
      return { calls };
    },
    'fake.statuses'(params) {
      const t = find(params.terminal);
      if (!t) fail('not_found', `no terminal "${params.terminal}"`);
      return { statuses: t.statuses, env: t.env };
    },
    async 'fake.stop'() {
      setTimeout(() => void shutdown(), 10);
      return {};
    },
  };

  const shutdown = async () => {
    await Promise.all([...terminals.values()].map((t) => end(t, 'server_stop')));
    process.exit(0);
  };

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    createInterface({ input: socket }).on('line', async (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const { id: callId, method, params = {} } = message;
      if (!method.startsWith('fake.') && method !== 'hello') calls.push({ method, params });
      const reply = (body) => {
        if (!socket.destroyed)
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: callId, ...body })}\n`);
      };
      const handler = methods[method];
      if (!handler) {
        reply({
          error: {
            code: -32601,
            message: `no method ${method}`,
            data: { kind: 'method_not_found' },
          },
        });
        return;
      }
      try {
        reply({ result: await handler(params) });
      } catch (error) {
        reply({
          error: { code: -32000, message: error.message, data: { kind: error.kind ?? 'internal' } },
        });
      }
    });
  });
  server.listen(address, () => {
    writeFileSync(path.join(dir, 'core.json'), JSON.stringify({ address, pid: process.pid, id }));
  });
  if (parent > 0) {
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch (error) {
        if (error.code !== 'EPERM') void shutdown();
      }
    }, 1_000).unref();
  }
  process.on('SIGTERM', () => void shutdown());
}
