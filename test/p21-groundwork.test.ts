// P21 "Tests, later" (docs/plans/P21-groundwork.md): part 1, auto-approve holds (each adapter's
// `askFlags`, passed explicitly by `interactiveCommand` when auto-approve is off, and its "don't ask"
// flags when it's on; DESIGN A8, FR-08.14, FR-17.34), and part 3, speed (the help table equals
// Commander's; a tokenless call in a live run's tree sees only its run's view and writes no row; a
// read gives the same output twice and writes nothing; P20 phases 1-2).
//
// Not covered: "a real Haiku turn asked to write a file with auto-approve off stops at a prompt"
// needs a real model call (a hand check, see test/real-tools.test.ts), and "the crash between report
// and run end" and the module budgets (test/import-graph.test.ts) are other agents' files.
// Covers FR-08.28.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InteractiveOptions, RunSpec } from '../src/adapters/contract.js';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import type { Io } from '../src/cli/context.js';
import { COMMANDS, commandProgram, main } from '../src/cli/main.js';
import { buildHelpTable } from '../src/cli/help-table.js';
import { ledgerFile } from '../src/home/home.js';
import { CALL_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { noStore } from './fake-store.js';
import { BIN, REPO_DIR, tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';
import type { ProcessInfo } from '../src/proc/tree.js';

// ---------------------------------------------------------------------------------------------
// Part 1: auto-approve holds
// ---------------------------------------------------------------------------------------------

const RUN: RunSpec = {
  run: 'r1',
  task: '01930000-0000-7000-8000-000000000001',
  kind: 'desk',
  lane: 'tool/model',
  model: 'model-x',
  dir: 'C:\\fleet\\runs\\t1',
  cwd: 'C:\\fleet\\runs\\t1\\work',
  context: 'C:\\fleet\\runs\\t1\\context.md',
  contextText: 'You are the main session.\n',
  prompt: 'Hello.',
  uuid: '3f2b8c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
  turn: 1,
  platform: 'win32',
};

interface InteractiveAdapter {
  permissionFlags(): string[];
  askFlags(): string[];
  interactiveCommand(run: RunSpec, options: InteractiveOptions): unknown;
}

/** The adapters, with what the plan's table (P21 part 1) says each asks with. */
const ADAPTERS: Record<string, { adapter: InteractiveAdapter; ask: string[]; dontAsk: string[] }> =
  {
    'claude-code': {
      adapter: claude,
      ask: ['--permission-mode', 'manual'],
      dontAsk: ['--permission-mode', 'bypassPermissions'],
    },
    codex: {
      adapter: codex,
      ask: ['--ask-for-approval', 'on-request'],
      dontAsk: ['--dangerously-bypass-approvals-and-sandbox'],
    },
    opencode: { adapter: opencode, ask: [], dontAsk: ['--auto'] },
    antigravity: {
      adapter: antigravity,
      ask: ['--settings', '{"agentMode":"","toolPermission":"request-review"}'],
      dontAsk: ['--dangerously-skip-permissions'],
    },
  };

/** The arguments of an interactive command that is one, else a failure. */
function argsOf(value: unknown): string[] {
  const command = value as { args?: string[]; firstTurn?: boolean };
  if (!command.args) throw new Error('no interactive command (a first turn or none)');
  return command.args;
}

/** True when `flags` appear in `args` in order, side by side. */
function holds(args: readonly string[], flags: readonly string[]): boolean {
  return args.some((_, i) => flags.every((flag, j) => args[i + j] === flag));
}

describe("auto-approve off puts each adapter's ask flags on its command line (P21 part 1, DESIGN A8)", () => {
  // A new Codex or Antigravity session opens with a headless first turn, so the interactive command
  // proper is a resume of a session: that is where the flags go.
  const open = (dontAsk?: boolean): InteractiveOptions => ({
    session: 's1',
    contextFile: RUN.context,
    ...(dontAsk === undefined ? {} : { dontAsk }),
  });

  for (const [name, { adapter, ask, dontAsk }] of Object.entries(ADAPTERS)) {
    it(`${name}: "off" passes its askFlags(), and not its don't-ask flags`, () => {
      expect(adapter.askFlags()).toEqual(ask);
      const args = argsOf(adapter.interactiveCommand(RUN, open(false)));
      expect(holds(args, adapter.askFlags()), args.join(' ')).toBe(true);
      expect(holds(args, dontAsk), args.join(' ')).toBe(false);
    });

    it(`${name}: "on" passes its don't-ask flags, and not its ask flags`, () => {
      const args = argsOf(adapter.interactiveCommand(RUN, open(true)));
      expect(holds(args, dontAsk), args.join(' ')).toBe(true);
      // An empty ask list (OpenCode) is "no flag"; the others' flags are absent.
      if (ask.length > 0) expect(holds(args, ask), args.join(' ')).toBe(false);
      // Every one of its permissionFlags() that an interactive mode takes is there too
      // (Claude Code's `--permission-prompts` is for `--print` only).
      const wanted = adapter
        .permissionFlags()
        .filter(
          (flag, i, all) =>
            flag !== '--permission-prompts' && all[i - 1] !== '--permission-prompts',
        );
      expect(holds(args, wanted), args.join(' ')).toBe(true);
    });

    it(`${name}: with no option the interactive command is "don't ask", as a take-over's`, () => {
      const args = argsOf(adapter.interactiveCommand(RUN, open()));
      expect(holds(args, dontAsk), args.join(' ')).toBe(true);
    });
  }

  it("Claude Code's ask mode is `manual` because its help lists no `default`; the don't-ask mode its help lists", () => {
    const help = readFileSync(
      path.join(REPO_DIR, 'test', 'fixtures', 'adapters', 'claude-code-help.txt'),
      'utf8',
    );
    const choices = /--permission-mode <mode>[\s\S]*?\(choices: ([^)]*)\)/.exec(help)?.[1] ?? '';
    expect(choices).toContain('"manual"');
    expect(choices).not.toContain('"default"');
    expect(choices).toContain('"bypassPermissions"');
  });

  it("Codex's interactive resume takes `--ask-for-approval on-request`, and a new session still opens headless", () => {
    const resumed = argsOf(codex.interactiveCommand(RUN, open(false)));
    expect(resumed[0]).toBe('resume');
    expect(resumed).toContain('--ask-for-approval');
    expect(resumed[resumed.indexOf('--ask-for-approval') + 1]).toBe('on-request');
    expect(codex.interactiveCommand(RUN, { contextFile: RUN.context, dontAsk: false })).toEqual({
      firstTurn: true,
    });
  });

  it('OpenCode has no ask flag: its off command carries no permission flag at all', () => {
    expect(opencode.askFlags()).toEqual([]);
    const args = argsOf(opencode.interactiveCommand(RUN, open(false)));
    expect(args).toEqual(['--standalone', '--session', 's1']);
    expect(args).not.toContain('--auto');
  });

  it('Antigravity asks by its own settings: request-review, with `agentMode` unset', () => {
    const args = argsOf(antigravity.interactiveCommand(RUN, open(false)));
    const at = args.indexOf('--settings');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(args[at + 1]!)).toEqual({ agentMode: '', toolPermission: 'request-review' });
    expect(args).not.toContain('--dangerously-skip-permissions');
  });

  it('a background run keeps "don\'t ask" whatever the main session picker says', () => {
    // Headless turns (start and resume) never take the ask flags: the run has nobody to answer.
    for (const [name, { adapter, ask }] of Object.entries(ADAPTERS)) {
      const mod = adapter as unknown as {
        startCommand(run: RunSpec): { args: string[] };
        resumeCommand(run: RunSpec, session: string, message: string): { args: string[] };
      };
      const run = { ...RUN, kind: 'task' as const };
      const flags = adapter.permissionFlags();
      for (const turn of [mod.startCommand(run), mod.resumeCommand(run, 's1', 'go on')]) {
        expect(holds(turn.args, flags), name).toBe(true);
        if (ask.length > 0) expect(holds(turn.args, ask), name).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Part 3: the help table equals Commander's
// ---------------------------------------------------------------------------------------------

/** Every command path of a table node, as `a b c`. */
function paths(
  nodes: Record<string, { commands?: Record<string, unknown> }> | undefined,
  prefix = '',
): string[] {
  return Object.entries(nodes ?? {}).flatMap(([name, node]) => [
    `${prefix}${name}`,
    ...paths(node.commands as never, `${prefix}${name} `),
  ]);
}

describe("the help table is Commander's (P21 part 3, P20 phase 1)", () => {
  const table = JSON.parse(
    readFileSync(path.join(REPO_DIR, 'dist', 'cli', 'help-table.json'), 'utf8'),
  ) as ReturnType<typeof buildHelpTable>;

  it("the built table equals what Commander's program gives now, texts and `reads` included", () => {
    const fresh = JSON.parse(JSON.stringify(buildHelpTable(commandProgram(), COMMANDS)));
    expect(fresh.command).toBe(table.command);
    expect(fresh.names).toEqual(table.names);
    expect(fresh.root).toEqual(table.root);
    expect(paths(fresh.commands)).toEqual(paths(table.commands));
    expect(fresh.commands).toEqual(table.commands);
  });

  it('lists every command Commander has, subcommands and aliases too', () => {
    const program = commandProgram();
    const walk = (command: ReturnType<typeof commandProgram>, prefix = ''): string[] =>
      command.commands.flatMap((child) => [
        `${prefix}${child.name()}`,
        ...walk(child, `${prefix}${child.name()} `),
      ]);
    expect(paths(table.commands).sort()).toEqual(walk(program).sort());
    const visible = program
      .createHelp()
      .visibleCommands(program)
      .flatMap((command) => [command.name(), ...(command.alias() ? [command.alias()!] : [])]);
    expect(table.names).toEqual(visible);
  });

  it('`--help` from the built entry (the table, no main.ts) is the text Commander prints, for the top level and commands', () => {
    for (const argv of [[], ['assign'], ['status'], ['task'], ['ledger'], ['flow']]) {
      let expected = '';
      const io: Io = {
        stdout: (text) => void (expected += text),
        stderr: (text) => void (expected += text),
        env: {},
        cwd: REPO_DIR,
        homedir: tempDir(),
        credentialStore: noStore,
        isTerminal: false,
      };
      void io;
      const program = commandProgram();
      let sub = program;
      for (const word of argv) sub = sub.commands.find((one) => one.name() === word)!;
      sub.configureHelp({ ...sub.configureHelp(), helpWidth: 80 });
      let text = '';
      sub.configureOutput({ writeOut: (out) => void (text += out) });
      sub.outputHelp();
      expected = text;
      const real = spawnSync(process.execPath, [BIN, ...argv, '--help'], {
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
      });
      expect(real.status, argv.join(' ')).toBe(0);
      expect(real.stdout, argv.join(' ')).toBe(expected);
    }
  });

  it('an unknown command is answered from the table with a suggestion and the usage exit', () => {
    const real = spawnSync(process.execPath, [BIN, 'stauts'], { encoding: 'utf8' });
    expect(real.status).toBe(2);
    expect(real.stderr).toMatch(/unknown command 'stauts'/);
    expect(real.stderr).toMatch(/Did you mean (one of )?[a-z, ]*status/);
  });
});

// ---------------------------------------------------------------------------------------------
// Part 3: pure reads, and a tokenless call in a live run's tree
// ---------------------------------------------------------------------------------------------

const open: Ledger[] = [];
afterEach(async () => {
  for (const ledger of open.splice(0)) await ledger.close();
});

/** The ledger as the harness, closed after the test. */
async function harness(home: string): Promise<Ledger> {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  open.push(ledger);
  return ledger;
}

/** A process as the tree reader reports it. */
function proc(pid: number, ppid: number, startedAt: number, name: string): ProcessInfo {
  return { pid, ppid, startedAt, name };
}

describe("a tokenless read inside a live run's tree (P21 part 3, P20 phase 2 B1, ADR-0018, ADR-0023)", () => {
  /** A colony with a running check run whose agent process is recorded. */
  async function withRun() {
    const home = await folder();
    const ledger = await harness(home);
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
    const agent = { pid: 4321, startedAt: Date.parse('2026-12-10T01:00:00Z') };
    await ledger.recordProcess(run.id, 1, agent);
    const inside = [
      proc(999, 4321, agent.startedAt + 5000, 'node.exe'),
      proc(4321, 1, agent.startedAt + 300, 'claude.exe'),
    ];
    return { home, ledger, run: run.id, task: task.id, inside };
  }

  it('is seen as that run, from a read-only open, and writes no `call.attributed` row', async () => {
    const { home, ledger, run, inside } = await withRun();
    const before = await ledger.historyEnd();
    const asRun = await openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: async () => inside,
      inspect: true,
    });
    try {
      expect(asRun.verifiedCaller).toMatchObject({ kind: 'run', run });
      expect(asRun.attribution).toMatchObject({ walked: true, run });
    } finally {
      await asRun.close();
    }
    expect(await ledger.history({ type: CALL_EVENTS.attributed })).toEqual([]);
    expect(await ledger.historyEnd()).toBe(before);
  });

  it("a read command run from inside the tree prints the run's view and writes nothing", async () => {
    const { home, ledger, run, inside } = await withRun();
    const before = await ledger.historyEnd();
    let stdout = '';
    let stderr = '';
    const code = await main(['status', '--debug', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: {},
      cwd: home,
      homedir: tempDir(),
      credentialStore: noStore,
      processChain: async () => inside,
    });
    expect(code, stderr).toBe(0);
    expect(stderr).toContain(`run ${run}'s agent process`);
    expect(stdout.length).toBeGreaterThan(0);
    expect(await ledger.history({ type: CALL_EVENTS.attributed })).toEqual([]);
    expect(await ledger.historyEnd()).toBe(before);
  });

  it('a pid another process reused is not the run, and outside every run the call is yours', async () => {
    const { home, ledger, inside } = await withRun();
    const reused = await openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: async () => [proc(4321, 1, inside[1]!.startedAt + 60_000, 'other.exe')],
      inspect: true,
    });
    try {
      expect(reused.verifiedCaller).toMatchObject({ kind: 'local' });
    } finally {
      await reused.close();
    }
    const outside = await openLedger(ledgerFile(home), {
      caller: resolveCaller({}),
      processChain: async () => [],
      inspect: true,
    });
    try {
      expect(outside.verifiedCaller).toMatchObject({ kind: 'local' });
    } finally {
      await outside.close();
    }
    expect(await ledger.history({ type: CALL_EVENTS.attributed })).toEqual([]);
  });
});

describe('each read command gives the same output twice, and writes nothing (P21 part 3, P20 phase 2)', () => {
  /** The files under the colony's ledger folder, with their sizes (a read changes none). */
  function ledgerFiles(home: string): string[] {
    const dir = path.join(home, 'ledger');
    return readdirSync(dir)
      .filter((name) => !name.endsWith('.lock'))
      .sort();
  }

  const READS = [
    ['inbox'],
    ['inbox', '--json'],
    ['stats'],
    ['stats', '--tokens'],
    ['outputs'],
    ['status'],
    ['status', '--lanes'],
    ['status', '--json'],
    ['task'],
    ['flow', 'list'],
    ['project', 'list'],
    ['history'],
  ];

  it('is repeatable, adds no row to the ledger and no file beside it', async () => {
    const home = await folder();
    await cli(home, ['project', 'add', 'shop', tempDir()]);
    const ledger = await harness(home);
    const end = await ledger.historyEnd();
    const files = ledgerFiles(home);
    // The same home folder for every call, so output naming it is the same.
    const homedir = tempDir();
    const run = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await main([...argv, '--colony', home], {
        stdout: (text) => void (stdout += text),
        stderr: (text) => void (stderr += text),
        env: {},
        cwd: home,
        homedir,
        credentialStore: noStore,
      });
      return { code, stdout, stderr };
    };
    for (const argv of READS) {
      const first = await run(argv);
      const second = await run(argv);
      expect(second.code, `${argv.join(' ')}: ${second.stderr}`).toBe(first.code);
      expect(second.stderr, argv.join(' ')).toBe(first.stderr);
      expect(second.stdout, argv.join(' ')).toBe(first.stdout);
      expect(await ledger.historyEnd(), `${argv.join(' ')} wrote a row`).toBe(end);
    }
    expect(ledgerFiles(home)).toEqual(files);
  });
});
