// P25 "Checks" (docs/plans/P25-thin-client.md): a read command is answered by the running daemon,
// with the same stdout, stderr and exit code as when it runs itself, even right after a write by
// another process; an older build's daemon, a hung daemon and a stale `daemon.json` all fall back; a
// tokenless call while a run is live falls back and a call with a run's token sees that run's view;
// a command not marked as a read is never run by the daemon; `wait` ends when the task does, through
// the daemon and after the daemon stops mid-wait.
//
// The client (`dist/bin.js`, `src/cli/thin.ts`) is exercised as a real process against a fake
// daemon (a plain socket server that records what it is sent) and against a real in-process
// `Daemon`; the daemon's side (`src/daemon/commands.ts`) is also called directly.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { readState, writeState } from '../src/checkup/kept.js';
import { coreCaller, localCaller, resolveCaller, type RunIdentity } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { CommandRunner } from '../src/daemon/commands.js';
import { daemonAlive } from '../src/daemon/alive.js';
import {
  currentBuild,
  daemonFilePath,
  readDaemonFile,
  removeDaemonFile,
  writeDaemonFile,
} from '../src/daemon/daemon-file.js';
import { Daemon } from '../src/daemon/daemon.js';
import { ledgerFile } from '../src/home/home.js';
import { ModHost } from '../src/host/client.js';
import { LEASES, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { ENV_PREFIX, NEST_ENV, RUN_TOKEN_ENV } from '../src/name.js';
import { PIPE_INTERFACE, rawCall } from '../src/pipe/raw.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { noStore } from './fake-store.js';
import { BIN, tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Out {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * `process.env` without the marks an agent tool leaves: called from an agent session, a command
 * could end with the first-run offer, once per session, and read that session's real history.
 */
function plainShell(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(CLAUDE|CODEX|GEMINI|OPENCODE|CURSOR|AI_AGENT)/i.test(name),
    ),
  );
}

/** The built `antctl` as its own process, without blocking this one (a daemon here must answer it). */
function bin(argv: string[], env: NodeJS.ProcessEnv = plainShell()): Promise<Out> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...argv], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => void (stdout += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => void (stderr += text));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** `process.env` without the keys named (any case), plus `extra`. */
function envWithout(names: string[], extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const drop = new Set(names.map((name) => name.toUpperCase()));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !drop.has(name.toUpperCase())),
  );
  return { ...env, ...extra };
}

/** A fresh pipe address that nothing listens on. */
function freeAddress(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\antctl-p25-${randomUUID()}`
    : path.join(tempDir(), 'p25.sock');
}

type Handler = (
  request: Record<string, unknown>,
  socket: net.Socket,
) => Record<string, unknown> | 'hang' | 'close';

interface FakeDaemon {
  address: string;
  requests: Record<string, unknown>[];
}

/**
 * A socket server standing in for a daemon: one JSON line in, the handler's reply out. It records
 * the requests; a handler may answer `hang` (never) or `close`.
 */
async function fakeDaemon(handler: Handler): Promise<FakeDaemon> {
  const address = freeAddress();
  const requests: Record<string, unknown>[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>;
      buffer = buffer.slice(end + 1);
      requests.push(request);
      const reply = handler(request, socket);
      if (reply === 'hang') return;
      if (reply === 'close') return void socket.destroy();
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(address, resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return { address, requests };
}

/** Writes `home`'s daemon file as a daemon of this build (or another) listening at `pipe`. */
function announce(
  home: string,
  pipe: string,
  options: { build?: string; pid?: number } = {},
): void {
  writeDaemonFile(home, {
    pipe,
    pid: options.pid ?? process.pid,
    build: options.build ?? currentBuild(),
    startedAt: new Date().toISOString(),
  });
}

const reply = (extra: Record<string, unknown>): Record<string, unknown> => ({
  v: PIPE_INTERFACE,
  ok: true,
  ...extra,
});

/** The ledger as the harness, closed after the test. */
async function harness(home: string): Promise<Ledger> {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  cleanups.push(() => ledger.close());
  return ledger;
}

/** Runs `argv` in this process as `antctl` would, with a fixed home folder so output is comparable. */
function inProcess(home: string, homedirFolder: string) {
  return async (argv: string[]): Promise<Out> => {
    let stdout = '';
    let stderr = '';
    const code = await main([...argv, '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: { [NEST_ENV]: process.env[NEST_ENV]! },
      cwd: home,
      homedir: homedirFolder,
      credentialStore: noStore,
    });
    return { code, stdout, stderr };
  };
}

/** A set of read commands (not `stats`: it prints a clock-relative start), and calls that fail, so exit codes and stderr are compared too. */
const READS: string[][] = [
  ['inbox'],
  ['inbox', '--json'],
  ['outputs'],
  ['status'],
  ['status', '--json'],
  ['flow', 'list'],
  ['project', 'list'],
  ['task', 'zzzzzz'],
];

// ---------------------------------------------------------------------------------------------
// The client against a fake daemon
// ---------------------------------------------------------------------------------------------

describe('the thin client (P25 point 2)', () => {
  it('answers a read from the daemon: its stdout, stderr and exit code, and sends the call as the plan says', async () => {
    const home = await folder();
    const daemon = await fakeDaemon(() =>
      reply({ type: 'command', stdout: 'FROM THE DAEMON\n', stderr: 'a warning\n', exitCode: 7 }),
    );
    announce(home, daemon.address);
    const out = await bin(
      ['inbox', '--colony', home],
      envWithout([RUN_TOKEN_ENV], {
        [`${ENV_PREFIX}P25_MARK`]: 'yes',
        NO_COLOR: '1',
        P25_SECRET_THING: 'must not travel',
      }),
    );
    expect(out).toEqual({ code: 7, stdout: 'FROM THE DAEMON\n', stderr: 'a warning\n' });
    expect(daemon.requests).toHaveLength(1);
    const call = daemon.requests[0] as {
      v: number;
      type: string;
      argv: string[];
      cwd: string;
      env: Record<string, string>;
      tty: { stdout: boolean; stderr: boolean };
      token?: string;
      build: string;
    };
    expect(call).toMatchObject({ v: PIPE_INTERFACE, type: 'command', build: currentBuild() });
    expect(call.argv).toEqual(['inbox', '--colony', home]);
    expect(call.cwd).toBe(process.cwd());
    expect(call.tty).toEqual({ stdout: false, stderr: false });
    expect(call.token).toBeUndefined();
    // Only the variables a command reads: ANTCTL_*, NO_COLOR, FORCE_COLOR, COLUMNS, TERM.
    expect(call.env[`${ENV_PREFIX}P25_MARK`]).toBe('yes');
    expect(call.env.NO_COLOR).toBe('1');
    expect(Object.keys(call.env).some((name) => name.includes('P25_SECRET'))).toBe(false);
    expect(
      Object.keys(call.env).every((name) =>
        /^(ANTCTL_|NO_COLOR$|FORCE_COLOR$|COLUMNS$|TERM$)/i.test(name),
      ),
    ).toBe(true);
  });

  it("sends the caller's run token with the call", async () => {
    const home = await folder();
    const daemon = await fakeDaemon(() =>
      reply({ type: 'command', stdout: '', stderr: '', exitCode: 0 }),
    );
    announce(home, daemon.address);
    await bin(
      ['inbox', '--colony', home],
      envWithout([RUN_TOKEN_ENV], { [RUN_TOKEN_ENV]: 'tok-123' }),
    );
    expect(daemon.requests[0]).toMatchObject({ token: 'tok-123' });
  });

  it('runs the command itself on a `fallback` reply, and keeps the file', async () => {
    const home = await folder();
    const local = await bin(['inbox', '--colony', home]);
    const daemon = await fakeDaemon(() => reply({ type: 'fallback', why: 'a test' }));
    announce(home, daemon.address);
    const out = await bin(['inbox', '--colony', home]);
    expect(daemon.requests).toHaveLength(1);
    expect(out).toEqual(local);
    expect(existsSync(daemonFilePath(home))).toBe(true);
  });

  it('runs itself when the reply is not a command reply (a refusal, a closed connection)', async () => {
    const home = await folder();
    const local = await bin(['inbox', '--colony', home]);
    for (const answer of [
      () => reply({ ok: false, type: 'refused', refused: 'no' }),
      () => 'close' as const,
    ]) {
      const daemon = await fakeDaemon(answer);
      announce(home, daemon.address);
      expect(await bin(['inbox', '--colony', home])).toEqual(local);
      expect(daemon.requests).toHaveLength(1);
    }
  });

  it("falls back for a daemon of another build, without even connecting (an older build's daemon)", async () => {
    const home = await folder();
    const local = await bin(['inbox', '--colony', home]);
    const daemon = await fakeDaemon(() =>
      reply({ type: 'command', stdout: 'WRONG\n', stderr: '', exitCode: 0 }),
    );
    announce(home, daemon.address, { build: 'an-older-build' });
    const out = await bin(['inbox', '--colony', home]);
    expect(out).toEqual(local);
    expect(out.stdout).not.toContain('WRONG');
    expect(daemon.requests).toEqual([]);
    // Another build's file is not a stale one: it stays.
    expect(readDaemonFile(home)?.build).toBe('an-older-build');
  });

  it('falls back on a stale daemon.json (no pipe there) and removes it after the failed connect', async () => {
    const home = await folder();
    const local = await bin(['inbox', '--colony', home]);
    announce(home, freeAddress(), { pid: 999_999 });
    expect(readDaemonFile(home)?.pid).toBe(999_999);
    const out = await bin(['inbox', '--colony', home]);
    expect(out).toEqual(local);
    expect(existsSync(daemonFilePath(home))).toBe(false);
  });

  it("removes a daemon file only while it still holds the pid that was read: a restarted daemon's is never removed", () => {
    const home = tempDir();
    // `ledger/` is made by a set-up colony; here only the file helpers matter.
    return folder().then((colony) => {
      void home;
      announce(colony, freeAddress(), { pid: 111 });
      expect(removeDaemonFile(colony, 222)).toBe(false);
      expect(readDaemonFile(colony)?.pid).toBe(111);
      expect(removeDaemonFile(colony, 111)).toBe(true);
      expect(readDaemonFile(colony)).toBeUndefined();
      // Missing is fine too.
      expect(removeDaemonFile(colony, 111)).toBe(false);
    });
  });

  it('falls back when a daemon accepts the call and never answers (a hung daemon), after its 10 s deadline', async () => {
    const home = await folder();
    const local = await bin(['inbox', '--colony', home]);
    const daemon = await fakeDaemon(() => 'hang');
    announce(home, daemon.address);
    const started = Date.now();
    const out = await bin(['inbox', '--colony', home]);
    expect(out).toEqual(local);
    expect(daemon.requests).toHaveLength(1);
    expect(Date.now() - started).toBeGreaterThan(9_000);
    // A hung (not a dead) pipe is not a stale file.
    expect(existsSync(daemonFilePath(home))).toBe(true);
  }, 60_000);

  it('never sends a command that is not marked as a read', async () => {
    const home = await folder();
    const daemon = await fakeDaemon(() =>
      reply({ type: 'command', stdout: 'SERVED\n', stderr: '', exitCode: 0 }),
    );
    announce(home, daemon.address);
    const notReads = [
      ['inbox', 'dismiss', 'zzzzzz'], // by its first argument
      ['assign'], // changes things
      ['project', 'add'], // changes things
      ['flow', 'start'], // a read only with --dry-run
      ['goal'], // runs itself: no show-only form
      ['task', 'zzzzzz', 'approve'], // `task <id>` is the read, `task <id> <decision>` is not
      ['inbox', '--safe'], // --safe is always run here
      ['--version'],
    ];
    for (const argv of notReads) {
      const out = await bin([...argv, '--colony', home]);
      expect(out.stdout, argv.join(' ')).not.toContain('SERVED');
    }
    expect(daemon.requests, JSON.stringify(daemon.requests)).toEqual([]);
    // And the reads the table does mark are sent: with `--dry-run`, `task <id>` alone, a bare inbox.
    for (const argv of [['flow', 'start', 'x', '--dry-run'], ['task', 'zzzzzz'], ['inbox']]) {
      const out = await bin([...argv, '--colony', home]);
      expect(out.stdout, argv.join(' ')).toContain('SERVED');
    }
    expect(daemon.requests).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------
// The daemon's side, called directly
// ---------------------------------------------------------------------------------------------

describe("the daemon's command runner (P25 point 3)", () => {
  const BUILD = 'test-build';

  async function runner(home: string, ledger: Ledger, log: string[] = []) {
    return new CommandRunner({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: (line) => log.push(line),
      build: BUILD,
    });
  }

  const call = (argv: string[], home: string, extra: Record<string, unknown> = {}) => ({
    v: PIPE_INTERFACE as typeof PIPE_INTERFACE,
    type: 'command' as const,
    argv: [...argv, '--colony', home],
    cwd: home,
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toUpperCase().startsWith(ENV_PREFIX)),
    ) as Record<string, string>,
    tty: { stdout: false, stderr: false },
    build: BUILD,
    ...extra,
  });

  /** A running check run of `home`'s, its agent process recorded, and its token. */
  async function liveCheckRun(ledger: Ledger, options: { process?: boolean } = {}) {
    const task = await ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const run = await ledger.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
    });
    if (options.process !== false) {
      await ledger.recordProcess(run.id, 1, { pid: 4321, startedAt: Date.now() - 60_000 });
    }
    const identity: RunIdentity = { run: run.id, task: task.id, runKind: 'check', turn: 1 };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, task: task.id, token };
  }

  it('runs each read as the command would itself: same stdout, stderr and exit code, errors included', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const local = inProcess(home, tempDir());
    for (const argv of READS) {
      const own = await local(argv);
      const served = await commands.runCommand(call(argv, home));
      expect(served, argv.join(' ')).toMatchObject({ type: 'command' });
      const got = served as unknown as { stdout: string; stderr: string; exitCode: number };
      expect(got.exitCode, argv.join(' ')).toBe(own.code);
      expect(got.stderr, argv.join(' ')).toBe(own.stderr);
      // `status` names the nest and the daemon: only compared when the same in both.
      if (!argv.includes('status')) expect(got.stdout, argv.join(' ')).toBe(own.stdout);
      else expect(got.stdout.length).toBeGreaterThan(0);
    }
  });

  it('reads are fresh: a write by another process shows in the very next read, as it does locally', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const before = await commands.runCommand(call(['project', 'list'], home));
    expect(before).toMatchObject({ type: 'command' });
    expect((before as { stdout: string }).stdout).not.toContain('shop');
    // Another process writes.
    const wrote = await bin(['project', 'add', 'shop', tempDir(), '--colony', home]);
    expect(wrote.code, wrote.stderr).toBe(0);
    const after = (await commands.runCommand(call(['project', 'list'], home))) as {
      stdout: string;
    };
    expect(after.stdout).toContain('shop');
    const own = await bin(['project', 'list', '--colony', home]);
    expect(after.stdout).toBe(own.stdout);
  });

  it('never runs a command that is not a read: it answers `fallback` and writes no row', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const end = await ledger.historyEnd();
    for (const argv of [
      ['project', 'add', 'shop', tempDir()],
      ['goal', 'add', 'a goal'],
      ['assign', '--bare', '--lane', 'a/x', '--task', 'x'],
      ['inbox', 'dismiss', 'zzzzzz'],
      ['create', 'person', 'ana', '--lane', 'a/x'],
      ['history', '--undo'],
      ['daemon', 'stop'],
    ]) {
      const served = await commands.runCommand(call(argv, home));
      expect(served, argv.join(' ')).toMatchObject({ type: 'fallback' });
    }
    expect(await ledger.historyEnd()).toBe(end);
    expect(await ledger.projects()).toEqual([]);
  });

  it('answers `fallback` for another build, help, version, --safe, stdin, no command and another colony', async () => {
    const home = await folder();
    const other = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const cases: [string, Record<string, unknown>][] = [
      ['another build', { ...call(['inbox'], home), build: 'other' }],
      ['help', call(['inbox', '--help'], home)],
      ['version', call(['--version'], home)],
      ['--safe', call(['inbox', '--safe'], home)],
      ['stdin', call(['inbox', '-'], home)],
      ['no command', { ...call([], home), argv: ['--colony', home] }],
      ['another colony', call(['inbox'], other)],
      ['no such command', call(['nosuchcommand'], home)],
    ];
    for (const [what, one] of cases) {
      const served = await commands.runCommand(one as never);
      expect(served, what).toMatchObject({ type: 'fallback' });
    }
  });

  it('a tokenless call is yours with no run live, and falls back while a run is live', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const log: string[] = [];
    const commands = await runner(home, ledger, log);
    expect(await commands.runCommand(call(['inbox'], home))).toMatchObject({ type: 'command' });
    await liveCheckRun(ledger);
    const served = await commands.runCommand(call(['inbox'], home));
    expect(served).toMatchObject({ type: 'fallback' });
    expect((served as { why: string }).why).toMatch(/a run is live/);
  });

  it('while a run is live, a read that is the same for everybody is served, and one about its caller falls back', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const log: string[] = [];
    const commands = await runner(home, ledger, log);
    const local = inProcess(home, tempDir());
    expect((await local(['project', 'add', 'shop', tempDir()])).code).toBe(0);
    // The check-up has something to say: told with no run live, kept for later while one is.
    const suggestion = { id: 's1' } as never;
    await writeState(ledger, { ...(await readState(ledger)), list: [suggestion] });
    expect(await commands.runCommand(call(['outputs'], home))).toMatchObject({ checkup: true });
    await liveCheckRun(ledger);
    const end = await ledger.historyEnd();
    for (const argv of [
      ['outputs'],
      ['flow', 'list'],
      ['flow', 'runs'],
      ['project', 'list'],
      ['project', 'show', 'shop'],
      ['ledger', 'list', 'tasks'],
      ['history', 'antctl.toml'],
    ]) {
      const own = await local(argv);
      expect(own.code, own.stderr).toBe(0);
      const served = await commands.runCommand(call(argv, home));
      expect(served, argv.join(' ')).toMatchObject({
        type: 'command',
        stdout: own.stdout,
        stderr: own.stderr,
        exitCode: own.code,
      });
    }
    for (const argv of [['status'], ['status', '--json'], ['tree'], ['stats']]) {
      const served = await commands.runCommand(call(argv, home));
      expect(served, argv.join(' ')).toMatchObject({ type: 'command', exitCode: 0 });
      // Hints that would have the caller find out who it is wait for another command.
      expect(served, argv.join(' ')).not.toMatchObject({ offer: true });
      expect(served, argv.join(' ')).not.toMatchObject({ checkup: true });
    }
    for (const argv of [
      ['inbox'],
      ['here'],
      ['task', 'zzzzzz'],
      ['knowledge', 'find', 'x'],
      ['review'],
    ]) {
      const served = await commands.runCommand(call(argv, home));
      expect(served, argv.join(' ')).toMatchObject({ type: 'fallback' });
    }
    // Still never a command that changes something or goes on, nor one with a bad token.
    for (const one of [
      call(['project', 'remove', 'shop'], home),
      call(['history', '--undo', 'x'], home),
      call(['ledger', 'feed', '--follow'], home),
      call(['status'], home, { token: 'not-a-token' }),
    ]) {
      expect(await commands.runCommand(one), one.argv.join(' ')).toMatchObject({
        type: 'fallback',
      });
    }
    expect(await ledger.historyEnd()).toBe(end);
    expect(log.filter((line) => line.includes('not served'))).toEqual([]);
  });

  it('while a run is live and a project is closed to some companies, every read finds out who asks, also once that project is removed', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const local = inProcess(home, tempDir());
    const ok = async (argv: string[]) => {
      const done = await local(argv);
      expect(done.code, done.stderr).toBe(0);
    };
    await ok(['project', 'add', 'shop', tempDir()]);
    // Another limit closes nothing.
    await ok(['limit', 'set', 'shop', 'budget', '50']);
    await liveCheckRun(ledger);
    const status = () => commands.runCommand(call(['status'], home));
    expect(await status()).toMatchObject({ type: 'command' });
    await ok(['limit', 'set', 'shop', 'allowed_vendors', 'anthropic']);
    expect(await status()).toMatchObject({ type: 'fallback' });
    await ok(['project', 'remove', 'shop']);
    expect(await status()).toMatchObject({ type: 'fallback' });
  });

  it('while a run is live, a read that would write is handed back before it writes: a part of yours, and a person that says no places', async () => {
    for (const make of [
      // A part of yours: its files are recorded first, as whose they are, before it loads.
      { argv: ['status', '--lanes'], before: (home: string) => void addFakeTool(home) },
      {
        argv: ['status', '--all'],
        before: async (home: string) => {
          const local = inProcess(home, tempDir());
          const lane =
            '\n[lanes."a/x"]\ntool = "claude"\nmodel = "x"\nvendor = "a"\npool = "a"\ntier = "mid"\n';
          appendFileSync(path.join(home, 'lanes.toml'), `${lane}\n[pools.a]\n`);
          const made = await local(['create', 'person', 'ana', '--lane', 'a/x']);
          expect(made.code, made.stderr).toBe(0);
          const file = path.join(home, 'persons', 'ana', 'person.toml');
          const text = readFileSync(file, 'utf8');
          writeFileSync(file, text.replace(/^everywhere.*\n/m, ''));
        },
      },
    ]) {
      const home = await folder();
      const ledger = await harness(home);
      const commands = await runner(home, ledger);
      await make.before(home);
      await liveCheckRun(ledger);
      const [end, scanned] = [await ledger.historyEnd(), await ledger.fileScanAt()];
      const served = await commands.runCommand(call(make.argv, home));
      expect(served, make.argv.join(' ')).toMatchObject({ type: 'fallback' });
      expect((served as { why: string }).why).toMatch(/a run is live/);
      expect(await ledger.historyEnd()).toBe(end);
      expect(await ledger.fileScanAt()).toBe(scanned);
    }
  });

  it('while a run is live, a project closed during the read, or limits that cannot be read, hand it back', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    await liveCheckRun(ledger);
    const limited = ledger.limitedProjects.bind(ledger);
    let asked = 0;
    ledger.limitedProjects = async () => {
      asked += 1;
      if (asked === 2) throw new Error('changed meanwhile');
      return limited();
    };
    expect(await commands.runCommand(call(['status'], home))).toMatchObject({ type: 'fallback' });
    expect(asked).toBe(2);
    expect(await commands.runCommand(call(['status'], home))).toMatchObject({ type: 'command' });
  });

  it("a call with a run's token is served as that run, writes nothing, and a bad token falls back", async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const { token, run } = await liveCheckRun(ledger);
    const end = await ledger.historyEnd();
    // A live run and a valid token: served, as the run (a run's `inbox` is its agent's, not yours).
    const served = await commands.runCommand(call(['status', '--json'], home, { token }));
    expect(served, JSON.stringify(served)).toMatchObject({ type: 'command', exitCode: 0 });
    // The run's view of `status`: itself live, and the same as the command run with that token.
    const own = await inProcess(home, tempDir())(['status', '--json']);
    expect(own.code).toBe(0);
    expect(own.stdout).toContain(run);
    const view = await (async () => {
      let stdout = '';
      await main(['status', '--json', '--colony', home], {
        stdout: (text) => void (stdout += text),
        stderr: () => undefined,
        env: { [RUN_TOKEN_ENV]: token, [NEST_ENV]: process.env[NEST_ENV]! },
        cwd: home,
        homedir: tempDir(),
        credentialStore: noStore,
      });
      return stdout;
    })();
    expect(JSON.parse((served as { stdout: string }).stdout)).toEqual(JSON.parse(view));
    expect(await ledger.historyEnd()).toBe(end);
    // An invalid token: the command runs itself, is refused and records the refusal.
    const bad = await commands.runCommand(call(['inbox'], home, { token: 'not-a-token' }));
    expect(bad).toMatchObject({ type: 'fallback' });
    expect((bad as { why: string }).why).toMatch(/token/);
  });

  it('a command that fails answers with its error text and exit code, exactly as it would print them', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = await runner(home, ledger);
    const own = await inProcess(home, tempDir())(['task', 'zzzzzz']);
    expect(own.code).not.toBe(0);
    const served = (await commands.runCommand(call(['task', 'zzzzzz'], home))) as {
      type: string;
      stderr: string;
      exitCode: number;
    };
    expect(served.type).toBe('command');
    expect(served.exitCode).toBe(own.code);
    expect(served.stderr).toBe(own.stderr);
    expect(served.stderr).not.toBe('');
  });

  it('a read longer than 250 ms is logged, and commands run one at a time', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const log: string[] = [];
    const commands = new CommandRunner({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: (line) => log.push(line),
      build: BUILD,
      // Below 0: a command that ends within half a millisecond, 0 ms rounded, is logged too.
      slowMs: -1,
    });
    const both = await Promise.all([
      commands.runCommand(call(['inbox'], home)),
      commands.runCommand(call(['outputs'], home)),
    ]);
    expect(both.map((one) => one.type)).toEqual(['command', 'command']);
    expect(log.some((line) => /^command inbox took \d+ ms$/.test(line))).toBe(true);
    expect(log.some((line) => /^command outputs took \d+ ms$/.test(line))).toBe(true);
    // A subcommand is named with its command, so the slow one of several is known (P75 point 4).
    await commands.runCommand(call(['flow', 'list'], home));
    expect(log.some((line) => /^command flow list took \d+ ms$/.test(line))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// A real daemon: the same output with and without it, and `wait`
// ---------------------------------------------------------------------------------------------

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runtime: 'native',
  daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs: 0 },
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
};

/** A colony with the fake tool's lanes ready, and a daemon running in this process. */
async function withDaemon() {
  const home = await folder();
  addFakeTool(home);
  const ledger = await harness(home);
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  const host = new ModHost({ env: { ...process.env } });
  const log: string[] = [];
  const daemon = await Daemon.start({
    home,
    homedir: homedir(),
    env: process.env,
    ledger,
    host,
    loader: new PartsLoader({ home }),
    settings: () => Promise.resolve(SETTINGS),
    log: (line) => log.push(line),
  });
  let stopped = false;
  void daemon.finished.then(() => (stopped = true));
  cleanups.push(async () => {
    if (!stopped) await daemon.stop('the test ended');
    await host.stop();
  });
  const stop = async () => {
    await daemon.stop('the test stopped it');
    stopped = true;
  };
  return { home, ledger, daemon, log, stop };
}

/** Runs `fn` with the daemon file moved aside, so a call is run by the process itself. */
async function withoutDaemonFile<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const file = daemonFilePath(home);
  const aside = `${file}.aside`;
  renameSync(file, aside);
  try {
    return await fn();
  } finally {
    renameSync(aside, file);
  }
}

/** The daemon's own answer to `argv`, called on its pipe. */
async function viaPipe(home: string, argv: string[], columns?: { told: string; real: number }) {
  const file = readDaemonFile(home)!;
  const result = await rawCall(
    file.pipe,
    {
      v: PIPE_INTERFACE,
      type: 'command',
      argv: [...argv, '--colony', home],
      cwd: process.cwd(),
      env: Object.fromEntries([
        ...Object.entries(process.env).filter(([name]) =>
          name.toUpperCase().startsWith(ENV_PREFIX),
        ),
        ...(columns ? [['COLUMNS', columns.told]] : []),
      ]),
      tty: {
        stdout: columns !== undefined,
        stderr: false,
        ...(columns ? { columns: columns.real } : {}),
      },
      build: currentBuild(),
    },
    { connectMs: 1_000, answerMs: 20_000 },
  );
  if (!result.ok) throw new Error(`the daemon's pipe gave ${result.why}`);
  return result.reply as { type: string; stdout?: string; stderr?: string; exitCode?: number };
}

describe('a real daemon: reads give the same output with and without it (P25 "Checks")', () => {
  it('writes daemon.json when its pipe is up and removes it when it stops; alive by ping', async () => {
    const { home, ledger, daemon, stop } = await withDaemon();
    const file = readDaemonFile(home);
    expect(file).toMatchObject({ pid: process.pid, build: currentBuild() });
    expect(file!.pipe).toBe(daemon.pipe.address);
    expect(Date.parse(file!.startedAt)).toBeGreaterThan(0);
    expect(await daemonAlive(home, ledger)).toMatchObject({
      alive: true,
      pid: process.pid,
      via: 'ping',
    });
    await stop();
    expect(existsSync(daemonFilePath(home))).toBe(false);
    // Nothing to ping and no holder in the ledger: not alive, and no process walk.
    expect((await daemonAlive(home)).alive).toBe(false);
  });

  it("fits the caller's terminal, also when COLUMNS says nothing of it", async () => {
    const { home } = await withDaemon();
    // Its tables fit; the line on the background helper isn't one.
    const wide = (text: string | undefined): number =>
      Math.max(
        ...(text ?? '')
          .split('\n')
          .filter((line) => !line.startsWith('background helper:'))
          .map((line) => line.length),
      );
    const at = async (told: string): Promise<string | undefined> =>
      (await viaPipe(home, ['status', '--lanes'], { told, real: 40 })).stdout;
    const fitted = await at('40');
    expect(wide(await at('400'))).toBeGreaterThan(wide(fitted));
    for (const none of ['', '0', 'x']) expect(await at(none), none).toBe(fitted);
  });

  it('answers each representative read as the command itself does, as a client process and on its pipe', async () => {
    const { home } = await withDaemon();
    // With no daemon to see, the first status checks the stale limits and says what failed; it's
    // done once here, so the reads below differ in nothing but who answers.
    await withoutDaemonFile(home, () => bin(['status', '--colony', home]));
    for (const argv of READS) {
      const own = await withoutDaemonFile(home, () => bin([...argv, '--colony', home]));
      const thin = await bin([...argv, '--colony', home]);
      const served = await viaPipe(home, argv);
      const label = argv.join(' ');
      // The daemon really served it (not a fallback).
      expect(served.type, label).toBe('command');
      expect(thin, label).toEqual(own);
      expect(
        { code: served.exitCode, stdout: served.stdout, stderr: served.stderr },
        label,
      ).toEqual(own);
    }
  }, 120_000);

  it('is fresh right after a write by another process, through the daemon', async () => {
    const { home } = await withDaemon();
    await withoutDaemonFile(home, () => bin(['status', '--colony', home]));
    expect((await bin(['project', 'list', '--colony', home])).stdout).not.toContain('shop');
    // The write is another process, run locally in the ledger's own transaction (never over the pipe).
    const wrote = await withoutDaemonFile(home, () =>
      bin(['project', 'add', 'shop', tempDir(), '--colony', home]),
    );
    expect(wrote.code, wrote.stderr).toBe(0);
    const goal = await bin(['goal', 'add', 'a fresh goal', '--colony', home]);
    expect(goal.code, goal.stderr).toBe(0);
    const projects = await bin(['project', 'list', '--colony', home]);
    expect(projects.stdout).toContain('shop');
    expect((await viaPipe(home, ['project', 'list'])).stdout).toBe(projects.stdout);
    const own = await withoutDaemonFile(home, () => bin(['project', 'list', '--colony', home]));
    expect(projects).toEqual(own);
    // And the goal shows in `status --all`, as it does locally.
    const status = await bin(['status', '--all', '--colony', home]);
    expect(status.stdout).toContain('a fresh goal');
    expect(status).toEqual(
      await withoutDaemonFile(home, () => bin(['status', '--all', '--colony', home])),
    );
  }, 60_000);

  it('a client falls back to running itself once the daemon is gone (no file, or a stale one)', async () => {
    const { home, stop } = await withDaemon();
    const withIt = await bin(['project', 'list', '--colony', home]);
    await stop();
    expect(await bin(['project', 'list', '--colony', home])).toEqual(withIt);
  });
});

describe('wait through the daemon (P25 point 5)', () => {
  /** A check task and the run that ends it, as the daemon's own runs would. */
  async function checkTask(ledger: Ledger) {
    return ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
  }
  async function endTask(ledger: Ledger, task: string) {
    const run = await ledger.startRun({
      task,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
    });
    await ledger.endRun(run.id, { reason: 'report', task: 'done' });
  }

  it('the runner answers when the task does: on a notify after its run ends, and `timeout` when the time runs out', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = new CommandRunner({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: () => undefined,
      build: 'b',
    });
    // A daemon is up (this process holds its lease), so the queued task can start (P19 point 12).
    await ledger.takeLease(LEASES.daemon);
    const task = await checkTask(ledger);
    const gone = new AbortController();
    const wait = {
      v: PIPE_INTERFACE as typeof PIPE_INTERFACE,
      type: 'wait' as const,
      target: task.id,
      build: 'b',
    };
    let settled = false;
    const pending = commands.wait({ ...wait, timeoutMs: 0 }, gone.signal).then((answer) => {
      settled = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    await endTask(ledger, task.id);
    commands.notify();
    expect(await pending).toMatchObject({ type: 'wait', kind: 'task', outcome: 'done' });
    // A task that never ends: the time asked for is up.
    const slow = await checkTask(ledger);
    const timed = await commands.wait({ ...wait, target: slow.id, timeoutMs: 400 }, gone.signal);
    expect(timed).toMatchObject({ type: 'wait', outcome: 'timeout' });
  });

  it('the runner answers `fallback` while a run is live and no token is given, for another build, and when it stops', async () => {
    const home = await folder();
    const ledger = await harness(home);
    const commands = new CommandRunner({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: () => undefined,
      build: 'b',
    });
    // A daemon is up (this process holds its lease), so the queued task can start (P19 point 12).
    await ledger.takeLease(LEASES.daemon);
    const task = await checkTask(ledger);
    const gone = new AbortController();
    const wait = {
      v: PIPE_INTERFACE as typeof PIPE_INTERFACE,
      type: 'wait' as const,
      target: task.id,
      timeoutMs: 0,
      build: 'b',
    };
    expect(await commands.wait({ ...wait, build: 'other' }, gone.signal)).toMatchObject({
      type: 'fallback',
    });
    // The daemon stops mid-wait: the wait is answered `fallback`, so its caller polls for the rest.
    const pending = commands.wait(wait, gone.signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    commands.close();
    expect(await pending).toMatchObject({ type: 'fallback' });
    expect(await commands.wait(wait, gone.signal)).toMatchObject({ type: 'fallback' });
    // With a run live and no token, the call falls back too.
    const live = await harness(await folder());
    const other = new CommandRunner({
      home,
      homedir: homedir(),
      env: process.env,
      ledger: live,
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: () => undefined,
      build: 'b',
    });
    const t = await live
      .as(localCaller())
      .createTask({ kind: 'check', title: 'check', lane: 'a/x' });
    const r = await live.startRun({
      task: t.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
    });
    await live.recordProcess(r.id, 1, { pid: 4321, startedAt: Date.now() - 60_000 });
    expect(await other.wait({ ...wait, target: t.id }, gone.signal)).toMatchObject({
      type: 'fallback',
    });
  });

  it('a `wait` client ends when the task does, through the daemon (it polls only every minute, so it was told)', async () => {
    const { home, ledger } = await withDaemon();
    const task = await checkTask(ledger);
    const started = Date.now();
    const waiting = bin([
      'wait',
      task.id.slice(-8),
      '--every',
      '60s',
      '--timeout',
      '120s',
      '--colony',
      home,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await endTask(ledger, task.id);
    // The daemon looks at its subscribers on a poke, a run's end and every few seconds.
    const out = await Promise.race([
      waiting,
      new Promise<Out>((resolve) =>
        setTimeout(() => resolve({ code: -1, stdout: 'never ended', stderr: '' }), 40_000),
      ),
    ]);
    expect(out.code, `${out.stdout}${out.stderr}`).toBe(0);
    expect(out.stdout).toMatch(/done/);
    // Polling every 60 s could not have noticed in this time: the subscription did.
    expect(Date.now() - started).toBeLessThan(45_000);
  }, 90_000);

  it('a `wait` client still ends when the task does after the daemon stops mid-wait (polling takes over)', async () => {
    const { home, ledger, stop } = await withDaemon();
    const task = await checkTask(ledger);
    const waiting = bin([
      'wait',
      task.id.slice(-8),
      '--every',
      '300ms',
      '--timeout',
      '120s',
      '--colony',
      home,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // The client loses its daemon, but the colony still has one (this process keeps its lease), so
    // the task can still start and `wait` doesn't end as `not-starting` (P19 point 12). The lease
    // stays through the stop: released and taken again, a poll in between would see no daemon.
    const release = ledger.releaseLease.bind(ledger);
    ledger.releaseLease = async (name, options) =>
      name === LEASES.daemon ? true : release(name, options);
    await stop();
    await endTask(ledger, task.id);
    const out = await Promise.race([
      waiting,
      new Promise<Out>((resolve) =>
        setTimeout(() => resolve({ code: -1, stdout: 'never ended', stderr: '' }), 40_000),
      ),
    ]);
    expect(out.code, `${out.stdout}${out.stderr}`).toBe(0);
    expect(out.stdout).toMatch(/done/);
  }, 90_000);
});
