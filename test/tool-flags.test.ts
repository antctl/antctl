// The owner's own "don't ask" flags of an agent tool (`lane flags`): the command and who may use
// it, the ledger's own refusals, the typed confirmation under agent tools, and the flags reaching
// the command lines of a made-up tool and of the shipped adapters.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useColony } from '../src/adapters/facts.js';
import type { RunSpec } from '../src/adapters/contract.js';
import { dontAskFault, holds } from '../src/adapters/takeover.js';
import { coreCaller, localCaller, ownerCaller, runCaller } from '../src/cli/caller.js';
import { confirmByTyping } from '../src/cli/confirm.js';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { RefusedError } from '../src/errors.js';
import { ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger, TOOL_FLAG_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { PipeServer } from '../src/pipe/server.js';
import type { ProcessInfo } from '../src/proc/tree.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { sessionPrograms } from '../src/sessions/outside.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { noStore } from './fake-store.js';
import { addGoal, assign, core, liveRun, ok } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';
import { cli, folder, type CliResult } from './work-helpers.js';

const SLOW = 90_000;

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 30_000, startTimeoutMs: 20_000 },
};

const open: { ledger: Ledger; host?: ModHost; pipe?: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe?.stop();
    await host?.stop();
    await ledger.close();
  }
});

async function ledgerAs(home: string, caller = localCaller()): Promise<Ledger> {
  const ledger = await openLedger(ledgerFile(home), { caller });
  open.push({ ledger });
  return ledger;
}

/** A folder with the made-up tool `fake`, whose adapter's own flags are `--yes`. */
async function fleet(): Promise<{ home: string; sessions: string }> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  return { home, sessions };
}

const at = (pid: number, ppid: number, name: string): ProcessInfo => ({
  pid,
  ppid,
  startedAt: 1_000,
  name,
});

interface Terminal {
  answer?: (code: string) => string;
  isTerminal?: boolean;
  parent?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * `antctl lane flags <args...>` in a made-up terminal of your own, typing back the code it prints.
 * `--colony` goes before any `--`, which takes the rest as flags.
 */
async function flags(home: string, args: string[], options: Terminal = {}): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const dashes = args.indexOf('--');
  const before = dashes < 0 ? args : args.slice(0, dashes);
  const after = dashes < 0 ? [] : args.slice(dashes);
  const answer = options.answer ?? ((code: string) => code);
  const io: Io = {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: options.env ?? {},
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    isTerminal: options.isTerminal ?? true,
    readLine: async () => answer(/type ([A-Z]{4}) and press Enter/.exec(stdout)?.[1] ?? ''),
    processChain: async () => [
      at(process.pid, 4, 'node.exe'),
      at(4, 0, options.parent ?? 'pwsh.exe'),
    ],
  };
  const code = await main(['lane', 'flags', ...before, '--colony', home, ...after], io);
  return { code, stdout, stderr };
}

/** What `lane flags fake --json` says. */
async function shown(home: string): Promise<unknown> {
  const result = await cli(home, ['lane', 'flags', 'fake', '--json']);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const OWN = { tool: 'fake', flags: ['--yes'], set: false, own: ['--yes'] };

describe('`lane flags` in your own terminal', () => {
  it(
    'sets flags, sets none and goes back with the right code, shown by --json each time',
    async () => {
      const { home } = await fleet();
      expect(await shown(home)).toEqual(OWN);

      const set = await flags(home, ['fake', '--', '--mine', '--too']);
      expect(set.code, set.stderr).toBe(0);
      expect(set.stdout).toMatch(/type [A-Z]{4} and press Enter/);
      expect(await shown(home)).toEqual({
        tool: 'fake',
        flags: ['--mine', '--too'],
        set: true,
        own: ['--yes'],
      });

      const none = await flags(home, ['fake', '--none']);
      expect(none.code, none.stderr).toBe(0);
      expect(await shown(home)).toEqual({ tool: 'fake', flags: [], set: true, own: ['--yes'] });

      const reset = await flags(home, ['fake', '--reset']);
      expect(reset.code, reset.stderr).toBe(0);
      expect(await shown(home)).toEqual(OWN);
    },
    SLOW,
  );

  it(
    'changes nothing with a wrong code',
    async () => {
      const { home } = await fleet();
      const wrong = (code: string): string => (code === 'AAAA' ? 'CCCC' : 'AAAA');
      const result = await flags(home, ['fake', '--', '--mine'], { answer: wrong });
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("the code didn't match");
      expect(await shown(home)).toEqual(OWN);
    },
    SLOW,
  );
});

describe('`lane flags` refuses anyone but you, and names the command to type', () => {
  const command = `${COMMAND} lane flags fake '--' --mine`;

  const refused = async (home: string, result: CliResult): Promise<void> => {
    expect(result.code, result.stderr).toBe(3);
    expect(result.stderr).toContain(command);
    expect(result.stdout).not.toMatch(/press Enter/);
    expect(await shown(home)).toEqual(OWN);
  };

  it(
    'without a terminal',
    async () => {
      const { home } = await fleet();
      await refused(home, await flags(home, ['fake', '--', '--mine'], { isTerminal: false }));
    },
    SLOW,
  );

  it(
    'as a run, by its run token',
    async () => {
      const { home } = await fleet();
      await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report', '--everywhere']);
      const run = await liveRun(home, 'person:ana');
      await refused(home, await flags(home, ['fake', '--', '--mine'], { env: run.env }));
    },
    SLOW,
  );

  it(
    "under a parent process that is an agent tool's program",
    async () => {
      const { home } = await fleet();
      const parent = process.platform === 'win32' ? 'claude.exe' : 'claude';
      const result = await flags(home, ['fake', '--', '--mine'], { parent });
      expect(result.stderr).toContain('an agent tool');
      await refused(home, result);
    },
    SLOW,
  );
});

describe("the ledger's own refusals", () => {
  const run = () =>
    runCaller({ run: 'r1', task: null, runKind: 'wake', turn: 1, agent: 'person:ana' });
  const through = () => ownerCaller('me', { session: 's1', tool: 'claude' });

  it('setToolFlags is only for you, not through a session', async () => {
    const { home } = await fleet();
    const ledger = await ledgerAs(home);
    for (const caller of [run(), localCaller(), coreCaller(), through()]) {
      await expect(ledger.as(caller).setToolFlags('fake', ['--mine'])).rejects.toThrow(
        RefusedError,
      );
      await expect(ledger.as(caller).setToolFlags('fake', undefined)).rejects.toThrow(RefusedError);
    }
    expect(await ledger.toolFlags('fake')).toBeUndefined();
    await ledger.as(ownerCaller('me')).setToolFlags('fake', ['--mine']);
    expect(await ledger.toolFlags('fake')).toEqual(['--mine']);
  });

  it('append writes no tool flag row for anyone, you included', async () => {
    const { home } = await fleet();
    const ledger = await ledgerAs(home);
    const callers = [run(), localCaller(), coreCaller(), through(), ownerCaller('me')];
    for (const caller of callers) {
      for (const type of Object.values(TOOL_FLAG_EVENTS)) {
        await expect(
          ledger.as(caller).append({ type, body: { tool: 'fake', flags: ['--mine'] } }),
        ).rejects.toThrow(RefusedError);
      }
    }
    expect(await ledger.history({ type: TOOL_FLAG_EVENTS.set })).toEqual([]);
    expect(await ledger.history({ type: TOOL_FLAG_EVENTS.reset })).toEqual([]);
  });

  it('refuses a flag that looks like a secret', async () => {
    const { home } = await fleet();
    const ledger = await ledgerAs(home);
    const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
    await expect(
      ledger.as(ownerCaller('me')).setToolFlags('fake', [`--token=${token}`]),
    ).rejects.toThrow(/looks like a secret/);
    expect(await ledger.toolFlags('fake')).toBeUndefined();
  });
});

describe('the typed confirmation under agent tools', () => {
  const request = { change: 'the flags of fake', command: `${COMMAND} lane flags fake --none` };

  /** The confirmation with this command's parent `parent`, typing the right code. */
  async function confirm(
    ledger: Ledger,
    parent: ProcessInfo,
    options: { toolPrograms?: string[]; env?: NodeJS.ProcessEnv } = {},
  ) {
    const io: Io = {
      stdout: () => undefined,
      stderr: () => undefined,
      env: options.env ?? {},
      cwd: '.',
      homedir: '.',
      credentialStore: noStore,
      isTerminal: true,
      readLine: async () => 'KMPT',
      processChain: async () => [at(100, parent.pid, 'node.exe'), parent],
    };
    return confirmByTyping(
      {
        io,
        ledger,
        toolPrograms: options.toolPrograms ?? sessionPrograms(),
        code: () => 'KMPT',
      },
      request,
    );
  }

  /** A colony with an adapter of its own that names its program and its process-id variable. */
  async function colony(): Promise<Ledger> {
    const home = await folder();
    writePart(home, 'mytool', {
      extra: [
        '[adapter]',
        'tool = "My Tool"',
        '',
        '[adapter.session]',
        'name = "mytool"',
        'env = ["MYTOOL_SESSION"]',
        'pid = "MYTOOL_PID"',
        'program = ["mytool-agent"]',
      ].join('\n'),
    });
    useColony(home);
    return ledgerAs(home);
  }

  it('accepts you under a plain shell', async () => {
    const ledger = await colony();
    await expect(confirm(ledger, at(50, 1, 'pwsh.exe'))).resolves.toMatchObject({
      kind: 'owner',
    });
  });

  it("refuses under a program a colony adapter's session names", async () => {
    const ledger = await colony();
    expect(sessionPrograms()).toContain('mytool-agent');
    await expect(confirm(ledger, at(50, 1, 'mytool-agent'))).rejects.toThrow(/an agent tool/);
  });

  it.each(['gemini', 'cursor-agent'])('refuses under %s', async (program) => {
    const ledger = await colony();
    await expect(confirm(ledger, at(50, 1, program))).rejects.toThrow(/an agent tool/);
  });

  it("refuses under a node whose command line holds a tool's script", async () => {
    const ledger = await colony();
    const script = 'C:\\tools\\mytool\\cli.js';
    const parent = {
      ...at(50, 1, 'node.exe'),
      commandLine: `"C:\\node\\node.exe" "${script}" --chat`,
    };
    await expect(confirm(ledger, parent, { toolPrograms: [script] })).rejects.toThrow(
      /an agent tool/,
    );
    // The same parent with no tool's script among the programs is a plain node.
    await expect(confirm(ledger, parent, { toolPrograms: ['mytool'] })).resolves.toMatchObject({
      kind: 'owner',
    });
  });

  it.each([
    ['CLAUDE_PID', 'claude'],
    ['MYTOOL_PID', 'mytool'],
  ])('refuses under the parent %s names, not one only inherited', async (variable, tool) => {
    const ledger = await colony();
    await expect(
      confirm(ledger, at(777, 1, 'x.exe'), { env: { [variable]: '777' } }),
    ).rejects.toThrow(new RegExp(`runs under ${tool} \\(pid 777\\), an agent tool`));
    await expect(
      confirm(ledger, at(50, 1, 'pwsh.exe'), { env: { [variable]: '999' } }),
    ).resolves.toMatchObject({ kind: 'owner' });
  });
});

/** The fake adapter's code, changed by `patch`; it must change. */
function patchAdapter(home: string, patch: (code: string) => string): void {
  const file = path.join(home, 'adapters', 'fake', 'index.js');
  const code = readFileSync(file, 'utf8');
  const patched = patch(code);
  if (patched === code) throw new Error('the adapter was not patched');
  writeFileSync(file, patched);
}

interface Runs {
  sessions: string;
  ledger: Ledger;
  /** Sets (or with undefined resets) the tool's flags as you. */
  set(flags: string[] | undefined): Promise<unknown>;
  /** A new task of ana's, run through `startTask`. */
  run(): ReturnType<typeof startTask>;
}

/** A folder with ana on the made-up tool, a goal and a serving harness. */
async function served(patch?: (code: string) => string): Promise<Runs> {
  const { home, sessions } = await fleet();
  if (patch) patchAdapter(home, patch);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
  const goal = await addGoal(home, ['ship it']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  return {
    sessions,
    ledger,
    set: (list) => ledger.as(ownerCaller('me')).setToolFlags('fake', list),
    async run() {
      const id = await assign(home, [
        'ana',
        '--goal',
        goal,
        '--lane',
        'fake/report',
        '--task',
        'do it',
        '--done-when',
        'it is done',
      ]);
      return startTask(deps, { task: (await ledger.task(id))! });
    },
  };
}

/** The arguments of every turn the tool served, oldest first. */
function turns(sessions: string): string[][] {
  const dir = path.join(path.dirname(sessions), 'flags-args');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((file) => JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as string[]);
}

/** The adapter running the tool that keeps its arguments. */
const recording = (code: string): string =>
  code.replace(
    /const TOOL = ".*";/,
    `const TOOL = ${JSON.stringify(path.join(REPO_DIR, 'test', 'fixtures', 'flags-tool.mjs'))};`,
  );

describe("the set flags on the made-up tool's command line", () => {
  it(
    'are yours when set, none when set to none, and its own after a reset',
    async () => {
      const f = await served((code) => {
        const patched = recording(code).replace(
          "[...['--yes'], '--model'",
          "[...(run.dontAskFlags ?? ['--yes']), '--model'",
        );
        if (!patched.includes('run.dontAskFlags')) throw new Error('the flags were not patched');
        return patched;
      });
      /** The arguments ahead of `--model` in each turn of one run. */
      const flagsOfRun = async (): Promise<string[][]> => {
        const before = turns(f.sessions).length;
        const result = await f.run();
        expect(result.outcome?.reason).toBe('report');
        const now = turns(f.sessions).slice(before);
        expect(now.length).toBeGreaterThan(0);
        return now.map((args) => args.slice(0, args.indexOf('--model')));
      };
      const each = async (expected: string[]): Promise<void> => {
        for (const got of await flagsOfRun()) expect(got).toEqual(expected);
      };

      await f.set(['--mine', '--too']);
      await each(['--mine', '--too']);
      await f.set([]);
      await each([]);
      await f.set(undefined);
      await each(['--yes']);
    },
    SLOW,
  );

  it.each([
    ['a list', ['--mine']],
    ['an empty list', []],
  ])(
    'an adapter that ignores %s is refused as an adapter failure',
    async (_, list) => {
      const f = await served(recording);
      await f.set(list);
      const result = await f.run();
      expect(result.outcome?.reason).toBe('adapter-failure');
      expect((await f.ledger.run(result.run.id))?.endReason).toBe('adapter-failure');
      // The tool never ran.
      expect(turns(f.sessions)).toEqual([]);
    },
    SLOW,
  );
});

const RUN: RunSpec = {
  run: 'r1',
  task: '01930000-0000-7000-8000-000000000001',
  kind: 'check',
  lane: 'tool/model',
  model: 'model-x',
  dir: 'C:\\fleet\\runs\\t1',
  cwd: 'C:\\fleet\\runs\\t1\\work',
  context: 'C:\\fleet\\runs\\t1\\context.md',
  contextText: 'You are on a check run.\n',
  prompt: 'Run the report command.',
  uuid: '3f2b8c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
  turn: 1,
  platform: 'win32',
  tools: 'full',
};

const MINE: RunSpec = { ...RUN, dontAskFlags: ['--mine'] };
const NONE: RunSpec = { ...RUN, dontAskFlags: [] };

/** Which of `flags` are among `args`. */
const among = (args: string[], list: string[]): string[] =>
  list.filter((flag) => args.includes(flag));

describe('the shipped adapters use the set flags', () => {
  const adapters = { 'claude-code': claude, codex, opencode, antigravity };

  it.each(Object.entries(adapters))('%s: its turns', (_, adapter) => {
    const own = adapter.permissionFlags();
    expect(own.length).toBeGreaterThan(0);
    const commands = (run: RunSpec) => [
      adapter.startCommand(run).args,
      adapter.resumeCommand(run, 'sess-1', 'next').args,
    ];
    for (const args of commands(MINE)) {
      expect(args).toContain('--mine');
      expect(holds(args, own)).toBe(false);
    }
    for (const args of commands(NONE)) {
      expect(args).not.toContain('--mine');
      expect(holds(args, own)).toBe(false);
    }
    for (const args of commands(RUN)) {
      expect(args).not.toContain('--mine');
      expect(holds(args, own)).toBe(true);
    }
  });

  it.each(Object.entries(adapters))('%s: its interactive command', (_, adapter) => {
    const interactive = (run: RunSpec): string[] => {
      const command = adapter.interactiveCommand(run, {
        session: 'sess-1',
        contextFile: run.context,
      });
      if (command === null || !('args' in command)) throw new Error('no interactive command');
      return command.args;
    };
    const plain = interactive(RUN);
    const none = interactive(NONE);
    const mine = interactive(MINE);
    expect(mine).toContain('--mine');
    expect(none).not.toContain('--mine');
    // What it passes on its own, which may differ from a turn's, is gone once you set yours.
    const its = plain.filter((arg) => !none.includes(arg));
    expect(its.length).toBeGreaterThan(0);
    expect(among(mine, its)).toEqual([]);
    expect(holds(mine, adapter.permissionFlags())).toBe(false);
    expect(mine.filter((arg) => arg !== '--mine')).toEqual(none);
  });

  it("Claude Code: a turn's own flags differ from its interactive ones, yours are one list", () => {
    const turn = claude.startCommand(RUN).args;
    const terminal = claude.interactiveCommand(RUN, { contextFile: RUN.context });
    if (!('args' in terminal)) throw new Error('no interactive command');
    expect(holds(turn, claude.permissionFlags())).toBe(true);
    expect(holds(terminal.args, claude.permissionFlags())).toBe(false);
    const yours = ['--mine', '--too'];
    const set = { ...RUN, dontAskFlags: yours };
    const mine = claude.interactiveCommand(set, { contextFile: RUN.context });
    if (!('args' in mine)) throw new Error('no interactive command');
    expect(holds(claude.startCommand(set).args, yours)).toBe(true);
    expect(holds(mine.args, yours)).toBe(true);
  });

  it('Codex at `edit` keeps its sandbox on linux and uses the setting on win32', () => {
    const linux: RunSpec = { ...MINE, tools: 'edit', platform: 'linux' };
    const start = codex.startCommand(linux).args;
    expect(start).not.toContain('--mine');
    expect(holds(start, ['-s', 'workspace-write'])).toBe(true);
    const resume = codex.resumeCommand(linux, 'sess-1', 'next').args;
    expect(resume).not.toContain('--mine');
    expect(resume).toContain('sandbox_mode="workspace-write"');
    for (const level of ['edit', 'shell'] as const) {
      const win: RunSpec = { ...MINE, tools: level };
      expect(codex.startCommand(win).args).toContain('--mine');
      expect(codex.resumeCommand(win, 'sess-1', 'next').args).toContain('--mine');
    }
  });
});

describe('`holds` and `dontAskFault`', () => {
  it.each([
    [['a', 'b', 'c'], [], true],
    [[], [], true],
    [['a', 'b', 'c'], ['b', 'c'], true],
    [['a', 'b', 'c'], ['a', 'c'], false],
    [['a', 'b'], ['b', 'a'], false],
    [[], ['a'], false],
  ])('holds(%j, %j) is %s', (args, list, expected) => {
    expect(holds(args, list)).toBe(expected);
  });

  const own = ['--yes'];
  const stillOwn = /still passes its own flags --yes/;
  const lacks = /lack the "don't ask" flags/;
  it.each<[string, string[], string[] | undefined, boolean, RegExp | undefined]>([
    ['its own, unset, full', ['--yes'], undefined, true, undefined],
    ['none passed, unset, full', ['x'], undefined, true, lacks],
    ['none passed, unset, below full', ['x'], undefined, false, undefined],
    ['yours passed', ['--mine'], ['--mine'], true, undefined],
    ['yours missing, full', ['x'], ['--mine'], true, /must use `run\.dontAskFlags`/],
    ['yours missing, below full', ['x'], ['--mine'], false, undefined],
    ['own left beside yours', ['--mine', '--yes'], ['--mine'], true, stillOwn],
    ['own left beside yours, below full', ['--yes'], ['--mine'], false, stillOwn],
    ['set to none, none passed', ['x'], [], true, undefined],
    ['set to none, own left', ['--yes'], [], true, stillOwn],
    ['set to none, own left, below full', ['--yes'], [], false, stillOwn],
    ['yours include its own', ['--yes', '--too'], ['--yes', '--too'], true, undefined],
  ])('%s', (_, args, set, full, fault) => {
    const found = dontAskFault(args, own, set, 'fake', full);
    if (fault === undefined) expect(found).toBeUndefined();
    else expect(found).toMatch(fault);
  });

  it('finds no fault in empty lists', () => {
    expect(dontAskFault([], [], undefined, 'fake', true)).toBeUndefined();
    expect(dontAskFault([], [], [], 'fake', true)).toBeUndefined();
  });
});
