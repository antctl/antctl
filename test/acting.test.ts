// P05 phase 2: who is acting (FR-03.21–FR-03.23, FR-09.13, FR-12.28; ADR-0023 §4, ADR-0009 §7–8):
// the parent chain, a call without a token from inside a run's process tree taken as that run's,
// the commands only you can run, `report` from inside a tree, and the typed confirmation.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreCaller, localCaller, resolveCaller, type RunIdentity } from '../src/cli/caller.js';
import {
  CODE_LETTERS,
  agentToolPrograms,
  confirmByTyping,
  confirmationCode,
} from '../src/cli/confirm.js';
import type { Io } from '../src/cli/context.js';
import { EXIT, RefusedError } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { CALL_EVENTS, WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { COMMAND, RUN_TOKEN_ENV } from '../src/name.js';
import { sendToPipe } from '../src/pipe/client.js';
import { PIPE_INTERFACE } from '../src/pipe/protocol.js';
import { PipeServer } from '../src/pipe/server.js';
import { runProgram } from '../src/proc/run.js';
import { startTimes, type ProcDeps } from '../src/proc/start-time.js';
import {
  parseLinuxProc,
  parseMacTree,
  msysShell,
  parseMsysPs,
  parseWindowsTree,
  processChain,
  programName,
  withRetries,
  type ProcessInfo,
} from '../src/proc/tree.js';
import { launcherFiles } from '../src/runs/launcher.js';
import { tokenForTurn } from '../src/runs/token.js';
import { BIN, envWith, tempDir, withoutAgentTools } from './helpers.js';
import { noStore } from './fake-store.js';
import { cli, folder } from './work-helpers.js';

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));

/** Git for Windows' own bash, the shell Claude Code runs commands in on Windows. */
const GIT_BASH = path.join(
  process.env.ProgramFiles ?? 'C:/Program Files',
  'Git',
  'usr',
  'bin',
  'bash.exe',
);

const FIELDS = {
  status: 'done',
  summary: 'check passed',
  outputs: 'none',
  unsure: 'none',
  next: 'none',
};
const asArgs = (fields: Record<string, string>): string[] =>
  Object.entries(fields).flatMap(([name, value]) => [`--${name}`, value]);

const open: { ledger: Ledger; pipe?: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, pipe } of open.splice(0)) {
    await pipe?.stop();
    await ledger.close();
  }
});

/** A folder with a running check run on a pipe this test serves, and its turn's live token. */
async function served(kind: 'check' | 'desk' = 'check') {
  const home = await folder();
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, pipe });
  const task =
    kind === 'desk'
      ? undefined
      : await ledger
          .as(localCaller())
          .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
  const run = await ledger.startRun({
    ...(task ? { task: task.id } : {}),
    lane: 'a/x',
    kind,
    why: 'w',
    effort: 'low',
    pipe: pipe.address,
  });
  const identity: RunIdentity = { run: run.id, task: task?.id ?? null, runKind: kind, turn: 1 };
  const { token } = await tokenForTurn(ledger, identity);
  pipe.open(token, identity);
  return { home, ledger, pipe, run: run.id, task: task?.id ?? null, token };
}

/** The fake agent, started and recorded as `run`'s agent process for its first turn. */
async function fakeAgent(ledger: Ledger, run: string) {
  const child = spawn(process.execPath, [FAKE_AGENT, BIN], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pid = child.pid!;
  const startedAt = (await startTimes([pid])).get(pid);
  expect(startedAt).toBeDefined();
  await ledger.recordProcess(run, 1, { pid, startedAt: startedAt! });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => void (out += chunk));
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  /** Runs `calls` as the agent's children, with no run token in their environment. */
  const calls = async (
    list: (string[] | { program: string; args: string[] })[],
  ): Promise<{ code: number; stdout: string; stderr: string }[]> => {
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === RUN_TOKEN_ENV) delete env[name];
    }
    child.stdin.write(`${JSON.stringify({ calls: list, env })}\n`);
    await exited;
    return JSON.parse(out) as { code: number; stdout: string; stderr: string }[];
  };
  return { pid, startedAt: startedAt!, calls };
}

const at = (pid: number, ppid: number, startedAt: number, name: string): ProcessInfo => ({
  pid,
  ppid,
  startedAt,
  name,
});

describe('the parent chain (P05 point 0.2)', () => {
  it('reads each OS from recorded outputs', () => {
    const windows = parseWindowsTree(
      [
        '4|0|1765000000000|System|',
        '1200|900|1765000100000|explorer.exe|C:\\Windows\\explorer.exe',
        '5120|1200|1765000200500|Windows Terminal.exe|C:\\Program Files\\WT\\Windows Terminal.exe',
        '',
        'garbage',
      ].join('\r\n'),
    );
    expect(windows.get(5120)).toEqual({
      ...at(5120, 1200, 1765000200500, 'Windows Terminal.exe'),
      path: 'C:\\Program Files\\WT\\Windows Terminal.exe',
    });
    expect(windows.get(4)).toEqual(at(4, 0, 1765000000000, 'System'));
    expect(windows.size).toBe(3);
    const msys = parseMsysPs(
      [
        '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
        '     1543       1    1543      25032  ?         197609 03:13:26 /usr/bin/bash',
        'I    1547    1543    1543      23264  pty0      197609 03:13:26 /usr/bin/sh',
      ].join('\n'),
    );
    expect(msys.byWinpid.get(23264)).toEqual({ pid: 1547, ppid: 1543 });
    expect(msys.winpidOf.get(1543)).toBe(25032);
    const mac = parseMacTree(
      [
        '    1     0 Tue Dec  8 22:15:46 2026 /sbin/launchd',
        '  812     1 Wed Dec  9 09:01:02 2026 /Applications/My Tool.app/Contents/MacOS/my tool',
      ].join('\n'),
    );
    expect(mac.get(812)).toMatchObject({ pid: 812, ppid: 1, name: 'my tool' });
    expect(mac.get(812)!.startedAt).toBe(new Date('Wed Dec  9 09:01:02 2026').getTime());
    const linux = parseLinuxProc(
      4242,
      '4242 (node (worker)) S 4100 4242 4100 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 12345 0 0',
      1_765_000_000,
    );
    expect(linux).toEqual(at(4242, 4100, 1_765_000_000_000 + 123_450, 'node (worker)'));
    expect(parseLinuxProc(1, '1 (x) Z 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5 0 0', 0)).toBe(
      undefined,
    );
  });

  it('walks up from a pid and stops at a parent that started after its child', async () => {
    const table = [
      '10|0|1000|init|',
      '20|10|2000|shell.exe|',
      '30|20|3000|claude.exe|',
      '40|30|4000|node.exe|',
      // 50's parent pid 60 was reused by a process started after it.
      '50|60|5000|orphan.exe|',
      '60|10|9000|later.exe|',
    ].join('\n');
    const deps: ProcDeps = {
      platform: 'win32',
      run: async () => table,
      readFile: async () => '',
      probe: () => undefined,
    };
    expect((await processChain(40, deps)).map((p) => p.name)).toEqual([
      'node.exe',
      'claude.exe',
      'shell.exe',
      'init',
    ]);
    expect((await processChain(50, deps)).map((p) => p.pid)).toEqual([50]);
    expect(await processChain(99, deps)).toEqual([]);
  });

  it("crosses a Git Bash exec through the shell's own process table", async () => {
    // claude.exe (30) runs bash (31), which forks (32, gone) and execs sh (33), which runs node (34).
    const table = [
      '30|1|3000|claude.exe|C:\\tools\\claude.exe',
      '31|30|3100|bash.exe|C:\\Git\\usr\\bin\\bash.exe',
      '33|32|3300|sh.exe|C:\\Git\\usr\\bin\\sh.exe',
      '34|33|3400|node.exe|C:\\node\\node.exe',
    ].join('\n');
    const ps = [
      '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
      '      100       1     100         31  ?         197609 03:13:26 /usr/bin/bash',
      '      101     100     100         33  ?         197609 03:13:27 /usr/bin/sh',
    ].join('\n');
    const ran: string[] = [];
    const deps: ProcDeps = {
      platform: 'win32',
      run: async (file) => {
        ran.push(file);
        return file === 'powershell.exe' ? table : ps;
      },
      readFile: async () => '',
      probe: () => undefined,
    };
    const findPs = (program: string | undefined) =>
      program?.startsWith('C:\\Git\\usr\\bin\\') ? 'C:\\Git\\usr\\bin\\ps.exe' : undefined;
    expect((await processChain(34, deps, findPs)).map((p) => p.pid)).toEqual([34, 33, 31, 30]);
    expect(ran).toEqual(['powershell.exe', 'C:\\Git\\usr\\bin\\ps.exe']);
    // Without the shell's table, the chain stops where Windows lost the parent.
    expect((await processChain(34, deps, () => undefined)).map((p) => p.pid)).toEqual([34, 33]);
  });

  it("goes on from the nearest process the shell knows when the orphan is a Windows program's stub", async () => {
    // bash (31) → env (gone) → sh (33, a stub the shell doesn't list) → node (34, listed under bash).
    const table = [
      '30|1|3000|agent.exe|C:/tools/agent.exe',
      '31|30|3100|bash.exe|C:/Git/usr/bin/bash.exe',
      '33|32|3300|sh.exe|C:/Git/usr/bin/sh.exe',
      '34|33|3400|node.exe|C:/node/node.exe',
    ].join('\n');
    const ps = [
      '      100       1     100         31  ?         197609 03:13:26 /usr/bin/bash',
      '      101     100     101         34  ?         197609 03:13:27 /c/node/node',
    ].join('\n');
    const deps: ProcDeps = {
      platform: 'win32',
      run: async (file) => (file === 'powershell.exe' ? table : ps),
      readFile: async () => '',
      probe: () => undefined,
    };
    const findPs = (program: string | undefined) =>
      program?.startsWith('C:/Git/') ? 'C:/Git/usr/bin/ps.exe' : undefined;
    expect((await processChain(34, deps, findPs)).map((p) => p.pid)).toEqual([34, 33, 31, 30]);
  });

  it('finds the Git Bash shell behind npm’s start script, the same for each of its commands', async () => {
    // Each command: sh runs the start script (gone from the table) and execs node.
    const ps = [
      '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
      '      100       1     100         31  ?         197609 03:13:26 /usr/bin/bash',
      '      101     100     100         34  ?         197609 03:13:27 /c/node/node',
      '      105     100     100         44  ?         197609 03:13:29 /c/node/node',
      '      107       1     107         54  ?         197609 03:13:29 /c/node/node',
    ].join('\n');
    const ran: string[] = [];
    const deps = (platform: NodeJS.Platform): ProcDeps => ({
      platform,
      run: async (file) => {
        ran.push(file);
        return ps;
      },
      readFile: async () => '',
      probe: () => undefined,
    });
    const findPs = (program: string | undefined) =>
      program === 'C:\\Git\\usr\\bin\\bash.exe' ? 'C:\\Git\\usr\\bin\\ps.exe' : undefined;
    const env = { SHELL: 'C:\\Git\\usr\\bin\\bash.exe' };
    expect(await msysShell(env, 34, deps('win32'), findPs)).toBe(31);
    expect(await msysShell(env, 44, deps('win32'), findPs)).toBe(31);
    // Its shell is gone, or it was started by something else.
    expect(await msysShell(env, 54, deps('win32'), findPs)).toBeUndefined();
    expect(await msysShell(env, 99, deps('win32'), findPs)).toBeUndefined();
    // Git for Windows starts its shell through a program in another folder, or names only that folder.
    for (const other of [
      { SHELL: 'C:\\Git\\bin\\bash.exe' },
      { EXEPATH: 'C:\\Git\\bin' },
      { EXEPATH: 'C:\\Git' },
    ]) {
      expect(await msysShell(other, 34, deps('win32'), findPs), JSON.stringify(other)).toBe(31);
    }
    expect(
      await msysShell({ SHELL: 'bash.exe' }, 34, deps('win32'), () => 'ps.exe'),
    ).toBeUndefined();
    // PowerShell, cmd and other systems: no program is started.
    ran.length = 0;
    expect(await msysShell({}, 34, deps('win32'), findPs)).toBeUndefined();
    expect(await msysShell(env, 34, deps('linux'), findPs)).toBeUndefined();
    expect(ran).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32' || !existsSync(GIT_BASH))(
    'is one session for the commands of one Git Bash script, through a start script as npm writes it',
    async () => {
      const home = await folder();
      const dir = tempDir();
      writeFileSync(
        path.join(dir, COMMAND),
        `#!/bin/sh\nexec node "${BIN.replaceAll('\\', '/')}" "$@"\n`,
      );
      const call = `./${COMMAND} here --json --colony "${home.replaceAll('\\', '/')}"`;
      // A plain shell of yours, also when the tests run inside an agent tool.
      const env = Object.fromEntries(
        Object.entries(withoutAgentTools(envWith({}))).filter(
          ([name]) => !/^(CLAUDE|CODEX_|GEMINI_CLI$|OPENCODE$|CURSOR_AGENT$|AI_AGENT$)/.test(name),
        ),
      ) as Record<string, string>;
      const { stdout, stderr } = await runProgram({
        program: GIT_BASH,
        args: ['--login', '-c', `cd "$(cygpath -u '${dir}')" && ${call}; ${call}; true`],
        env,
        cwd: dir,
        timeoutMs: 60_000,
      });
      const sessions = stdout
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { session: { id: string } }).session.id);
      expect(sessions, stderr).toHaveLength(2);
      expect(sessions[1]).toBe(sessions[0]);
    },
    90_000,
  );

  it('names a Linux program by its command line when the system gives its main thread', async () => {
    const files: Record<string, string> = {
      '/proc/stat': 'cpu 1\nbtime 1000\n',
      '/proc/30/stat': '30 (node-MainThread) S 20 30 30 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 300 0',
      '/proc/30/cmdline': 'node\0/usr/bin/codex\0exec\0',
      '/proc/20/stat': '20 (claude) S 10 20 20 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 200 0',
      '/proc/10/stat': '10 (MainThread) S 0 10 10 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100 0',
    };
    const deps: ProcDeps = {
      platform: 'linux',
      run: async () => '',
      readFile: async (file) => files[file] ?? Promise.reject(new Error(`no ${file}`)),
      probe: () => undefined,
    };
    const chain = await processChain(30, deps);
    expect(chain.map((one) => [one.pid, one.name, one.script])).toEqual([
      [30, 'node', 'codex'],
      [20, 'claude', undefined],
      // Its command line can't be read: what the system said.
      [10, 'MainThread', undefined],
    ]);
  });

  it("reads this process's own chain on this machine", async () => {
    const chain = await processChain(process.pid);
    expect(chain[0]?.pid).toBe(process.pid);
    expect(chain[1]?.pid).toBe(process.ppid);
    expect(programName(chain[0]!.name)).toBe(programName('node.exe'));
  });

  it.runIf(process.platform === 'win32')(
    'asks the system’s own PowerShell, not a file of that name in the folder it works in',
    () => {
      const dir = tempDir();
      const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      copyFileSync(path.join(system32, 'whoami.exe'), path.join(dir, 'powershell.exe'));
      const tree = pathToFileURL(path.join(path.dirname(BIN), 'proc', 'tree.js')).href;
      const env = envWith({});
      // Some agent tools set this for their commands; a plain terminal doesn't. The test runner
      // writes its name in capitals.
      for (const name of Object.keys(env)) {
        if (/^NoDefaultCurrentDirectoryInExePath$/i.test(name)) delete env[name];
      }
      const ran = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { processChain } = await import(${JSON.stringify(tree)});
console.log((await processChain(process.pid)).length);`,
        ],
        { cwd: dir, env, encoding: 'utf8' },
      );
      expect(Number(ran.stdout), ran.stderr).toBeGreaterThan(1);
    },
  );

  it('compares program names without extension, and without case on Windows', () => {
    expect(programName('Claude.EXE', 'win32')).toBe('claude');
    expect(programName('codex.cmd', 'win32')).toBe('codex');
    expect(programName('Claude', 'linux')).toBe('Claude');
    expect(
      agentToolPrograms([
        { command: 'claude' },
        { command: 'codex', native: ['vendor/x86_64-pc-windows-msvc/codex/codex.exe'] },
      ]),
    ).toEqual([programName('claude'), programName('codex')]);
  });
});

describe('a call without a token (FR-03.21, FR-09.13, ADR-0023 §4)', () => {
  it('is yours with no walk while no run is running', async () => {
    const home = await folder();
    const chain = vi.fn(async () => [] as ProcessInfo[]);
    const ledger = await openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: chain,
    });
    try {
      expect(chain).not.toHaveBeenCalled();
      expect(ledger.attribution).toEqual({ walked: false });
      expect(ledger.verifiedCaller).toMatchObject({ kind: 'local' });
      expect(ledger.verifiedCaller).not.toHaveProperty('unchecked');
    } finally {
      await ledger.close();
    }
  });

  it("is the run's when its parents hold the run's agent process; a desk's is yours", async () => {
    const { home, ledger, run, task } = await served();
    const agent = { pid: 4321, startedAt: Date.parse('2026-12-10T01:00:00Z') };
    await ledger.recordProcess(run, 1, agent);
    const inside = [
      at(999, 4321, agent.startedAt + 5000, 'node.exe'),
      at(4321, 1, agent.startedAt + 300, 'claude.exe'),
    ];
    const asRun = await openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: async () => inside,
    });
    try {
      expect(asRun.verifiedCaller).toMatchObject({
        kind: 'run',
        run,
        task,
        runKind: 'check',
        turn: 1,
      });
      expect(asRun.attribution).toMatchObject({ walked: true, run });
    } finally {
      await asRun.close();
    }
    const [row] = await ledger.history({ type: CALL_EVENTS.attributed });
    expect(row).toMatchObject({ actor: 'core', body: { run, task, by: 'process tree' } });
    // A pid reused by another process (its start time differs) isn't the agent.
    const reused = await openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: async () => [at(4321, 1, agent.startedAt + 60_000, 'other.exe')],
    });
    try {
      expect(reused.verifiedCaller).toMatchObject({ kind: 'local' });
      expect(reused.attribution).toMatchObject({ walked: true });
    } finally {
      await reused.close();
    }

    const desk = await served('desk');
    await desk.ledger.recordProcess(desk.run, 1, agent);
    const fromDesk = await openLedger(ledgerFile(desk.home), {
      caller: resolveCaller({}),
      processChain: async () => inside,
    });
    try {
      expect(fromDesk.verifiedCaller).toMatchObject({ kind: 'local', desk: desk.run });
    } finally {
      await fromDesk.close();
    }
  });

  it('retries a failed read of the parents, keeps no failure, and says so in plain words (R05 M5)', async () => {
    let calls = 0;
    const flaky = async (): Promise<ProcessInfo[]> => {
      calls++;
      if (calls === 1)
        throw new Error('powershell.exe -NoProfile -Command Get-CimInstance timed out');
      if (calls === 2) return [];
      return [at(process.pid, 1, Date.now(), 'node.exe')];
    };
    expect((await withRetries(flaky, [1, 1])).map((one) => one.pid)).toEqual([process.pid]);
    expect(calls).toBe(3);
    const broken = vi.fn(async (): Promise<ProcessInfo[]> => {
      throw new Error('powershell.exe -NoProfile -Command Get-CimInstance timed out');
    });
    await expect(withRetries(broken, [1])).rejects.toThrow(/Get-CimInstance/);
    expect(broken).toHaveBeenCalledTimes(2);

    const { home, ledger, run } = await served();
    await ledger.recordProcess(run, 1, { pid: 4321, startedAt: Date.now() });
    const failed = openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: broken,
    });
    await expect(failed).rejects.toThrow(
      "couldn't tell whether this command comes from a running agent: the list of processes didn't come back",
    );
    await expect(failed).rejects.not.toThrow(/powershell|Get-CimInstance/);
  });

  it("from a fake agent's tree is that run's; its scrub is refused and recorded; outside, it's yours (R02 E)", async () => {
    const { home, ledger, pipe, run, task } = await served();
    const agent = await fakeAgent(ledger, run);
    const [status, scrub, report] = await agent.calls([
      ['status', '--debug', '--colony', home],
      ['ledger', 'scrub', '#1', '--colony', home],
      ['report', ...asArgs(FIELDS), '--colony', home],
    ]);
    expect(status?.code, status?.stderr).toBe(0);
    expect(status?.stderr).toMatch(
      new RegExp(`debug: read the process tree in \\d+ ms: run ${run}'s agent process`),
    );
    expect(scrub?.code, scrub?.stderr).toBe(EXIT.refused);
    expect(scrub?.stderr).toMatch(/only you can run `antctl ledger scrub`, not a check run/);
    expect(report?.code, report?.stderr).toBe(0);
    expect(report?.stdout).toMatch(`recorded your report (done) for task ${task}`);

    const attributed = await ledger.history({ type: CALL_EVENTS.attributed });
    // `status` is the run's call too (its debug line) but only reads, so it writes no row (P20 phase 2).
    expect(attributed.map((row) => (row.body as { run: string }).run)).toEqual([run, run]);
    expect(await ledger.history({ type: CALL_EVENTS.refused })).toEqual([
      expect.objectContaining({
        actor: 'core',
        body: expect.objectContaining({ run, command: 'ledger scrub' }),
      }),
    ]);
    expect(await ledger.report(run)).toMatchObject({ status: 'done', via: 'command' });
    expect(pipe.received(run)).toMatchObject({ status: 'done' });
    const [stored] = await ledger.history({ type: WORK_EVENTS.report });
    expect(stored?.actor).toBe(`run:${run}`);

    // The same calls from this test, outside every run, are yours.
    const mine = await cli(home, ['status', '--debug']);
    expect(mine.code, mine.stderr).toBe(0);
    expect(mine.stderr).toMatch(/debug: read the process tree in \d+ ms: no run's agent process/);
    const reanchor = await cli(home, ['ledger', 'reanchor', '--reason', 'test']);
    expect(reanchor.code, reanchor.stderr).toBe(0);
    expect(await ledger.history({ type: CALL_EVENTS.attributed })).toHaveLength(2);

    // A report from a process outside the run's tree is refused, and recorded.
    const outside = await sendToPipe(pipe.address, {
      v: PIPE_INTERFACE,
      type: 'report',
      run,
      pid: process.pid,
      fields: FIELDS,
    });
    expect(outside).toMatchObject({
      ok: false,
      refused: expect.stringMatching(/isn't inside run/),
    });
    expect(await ledger.history({ type: CALL_EVENTS.refused })).toHaveLength(2);
    const local = await cli(home, ['report', ...asArgs(FIELDS)]);
    expect(local.code).toBe(EXIT.refused);
    expect(local.stderr).toMatch(/comes from outside every run/);
  }, 60_000);

  it.skipIf(!existsSync(GIT_BASH))(
    "through Git Bash and the run's launcher, with the token unset, is still the run's",
    async () => {
      const { home, ledger, run } = await served();
      const bin = path.join(tempDir(), 'bin');
      mkdirSync(bin);
      for (const file of launcherFiles()) {
        writeFileSync(path.join(bin, path.basename(file.path)), file.content);
      }
      const launcher = path.join(bin, COMMAND).replaceAll('\\', '/');
      const agent = await fakeAgent(ledger, run);
      // `; true` keeps bash from exec'ing the command itself, as an agent tool's shell does.
      const [result] = await agent.calls([
        {
          program: GIT_BASH,
          args: [
            '-c',
            `env -u ${RUN_TOKEN_ENV} sh '${launcher}' status --debug --colony '${home.replaceAll('\\', '/')}'; true`,
          ],
        },
      ]);
      expect(result?.code, result?.stderr).toBe(0);
      // A read writes no row (P20 phase 2); its debug line says whose call it is.
      expect(result?.stderr).toContain(`run ${run}'s agent process`);
    },
    60_000,
  );
});

describe('commands only you can run (FR-03.23, FR-12.28)', () => {
  it('refuse a run with its token, exit 3, and record it; a desk passes', async () => {
    const { home, ledger, run, token } = await served();
    for (const argv of [
      ['ledger', 'scrub', '#1'],
      ['ledger', 'reanchor'],
      ['ledger', 'restore', '2026-01-01'],
    ]) {
      const result = await cli(home, argv, { [RUN_TOKEN_ENV]: token });
      expect(result.code, argv.join(' ')).toBe(EXIT.refused);
      expect(result.stderr).toMatch(/only you can run/);
    }
    const refused = await ledger.history({ type: CALL_EVENTS.refused });
    expect(refused.map((row) => (row.body as { command: string }).command)).toEqual([
      'ledger scrub',
      'ledger reanchor',
      'ledger restore',
    ]);
    expect(refused.every((row) => (row.body as { run: string }).run === run)).toBe(true);
    const desk = await served('desk');
    const fromDesk = await cli(desk.home, ['ledger', 'reanchor', '--reason', 'desk'], {
      [RUN_TOKEN_ENV]: desk.token,
    });
    expect(fromDesk.code, fromDesk.stderr).toBe(0);
  });
});

describe('the typed confirmation (FR-03.07, ADR-0009 §8, P05 point 0.4)', () => {
  /** A fake terminal: what's printed, and the line typed (undefined: none in time). */
  function terminal(typed: string | undefined, options: Partial<Io> = {}) {
    let out = '';
    const io: Io = {
      stdout: (text) => void (out += text),
      stderr: () => undefined,
      env: {},
      cwd: '.',
      homedir: '.',
      credentialStore: noStore,
      isTerminal: true,
      readLine: async () => typed,
      processChain: async () => [at(100, 50, 1000, 'node.exe'), at(50, 1, 500, 'pwsh.exe')],
      ...options,
    };
    return { io, out: () => out };
  }
  const request = {
    change: 'remove max_effort = "high" from ana (set by you)',
    command: 'antctl limit remove ana max_effort',
  };
  const tools = agentToolPrograms([{ command: 'claude' }, { command: 'codex' }]);

  it('prints four letters with no look-alikes', () => {
    for (let i = 0; i < 50; i++) {
      expect(confirmationCode()).toMatch(new RegExp(`^[${CODE_LETTERS}]{4}$`));
    }
    expect(CODE_LETTERS).not.toMatch(/[BILOQSZ]/);
  });

  it('accepts the right code typed in your own terminal, as the owner', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: localCaller(), owner: 'sam' });
    open.push({ ledger });
    const { io, out } = terminal('kmpt ');
    const owner = await confirmByTyping(
      { io, ledger, toolPrograms: tools, code: () => 'KMPT' },
      request,
    );
    expect(owner).toMatchObject({ kind: 'owner' });
    expect(out()).toContain(request.change);
    expect(out()).toMatch(/type KMPT and press Enter within 60 s/);
    const { row } = await ledger.as(owner).append({ type: 'limit.test', body: {} });
    expect(row).toMatchObject({ actor: expect.stringMatching(/^owner:/), origin: 'you' });
  });

  it('refuses without a terminal, inside a run, under an agent tool, a wrong code or none, and records each', async () => {
    const { home, ledger, run } = await served();
    const agent = { pid: 4321, startedAt: 1_000 };
    await ledger.recordProcess(run, 1, agent);
    const you = await openLedger(ledgerFile(home), { caller: localCaller() });
    open.push({ ledger: you });
    const claude = process.platform === 'win32' ? 'Claude.exe' : 'claude';
    const cases: [Io, RegExp][] = [
      [terminal('KMPT', { isTerminal: false }).io, /aren't both a terminal/],
      [
        terminal('KMPT', {
          processChain: async () => [at(100, 4321, 2000, 'node.exe'), at(4321, 1, 1000, 'x.exe')],
        }).io,
        new RegExp(`inside run ${run}'s process tree`),
      ],
      [
        terminal('KMPT', {
          // Named as this machine's system would.
          processChain: async () => [at(100, 70, 2000, 'node'), at(70, 1, 1000, claude)],
        }).io,
        new RegExp(`runs under ${claude} \\(pid 70\\), an agent tool`),
      ],
      [
        terminal('KMPT', {
          // A tool that is a script: its runtime's name, and the script's.
          processChain: async () => [
            at(100, 70, 2000, 'node'),
            { ...at(70, 1, 1000, 'node'), script: 'claude' },
          ],
        }).io,
        /an agent tool/,
      ],
      [terminal('KMPX').io, /the code didn't match/],
      [terminal(undefined).io, /no code was typed within 60 s/],
    ];
    for (const [io, why] of cases) {
      const attempt = confirmByTyping(
        { io, ledger: you, toolPrograms: tools, code: () => 'KMPT' },
        request,
      );
      await expect(attempt).rejects.toThrow(RefusedError);
      await expect(attempt).rejects.toThrow(why);
    }
    const refused = await ledger.history({ type: CALL_EVENTS.confirmRefused });
    expect(refused).toHaveLength(cases.length);
    expect(refused[0]?.body).toMatchObject({ command: request.command, by: 'local' });
    // A run's own call is refused before anything is asked.
    const { token } = await tokenForTurn(ledger, {
      run,
      task: (await ledger.run(run))!.task,
      runKind: 'check',
      turn: 2,
    });
    const asRun = await openLedger(ledgerFile(home), {
      caller: resolveCaller({ [RUN_TOKEN_ENV]: token }),
    });
    open.push({ ledger: asRun });
    await expect(
      confirmByTyping({ io: terminal('KMPT').io, ledger: asRun, toolPrograms: tools }, request),
    ).rejects.toThrow(/a check run can't confirm it/);
    const error = await confirmByTyping(
      { io: terminal('KMPX').io, ledger: you, toolPrograms: tools, code: () => 'KMPT' },
      request,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      exitCode: EXIT.refused,
      fix: `type it yourself, in your own terminal: ${request.command}`,
    });
  });
});
