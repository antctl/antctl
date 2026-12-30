import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { Command, CommanderError, Help, type Option } from 'commander';
import { HELP_ALL, asksHelpAll, suggestions } from './help-table.js';
import { appVersion } from '../app.js';
import { EXIT, AppError, QuietExit, UsageError, errorLine, type ExitCode } from '../errors.js';
import { useColony } from '../adapters/facts.js';
import { homeIsSetUp, resolveHome } from '../home/home.js';
import { COLONY_ENV, COMMAND, DEFAULT_COLONY, PRODUCT_NAME } from '../name.js';
import { renderAnsiLogo, type LogoStream } from '../logo.js';
import { loadSettings, type Settings } from '../settings/settings.js';
import { resolveCaller } from './caller.js';
import type { CommandSpec, Context, Io } from './context.js';

export interface GlobalOptions {
  colony?: string;
  safe?: boolean;
  json?: boolean;
  debug?: boolean;
}

/** One line from stdin, or undefined when none comes within `timeoutMs` or stdin ends. */
function readOneLine(timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const lines = createInterface({ input: process.stdin, terminal: false });
    let settled = false;
    const done = (line: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      resolve(line);
    };
    const timer = setTimeout(() => done(undefined), timeoutMs);
    lines.once('line', (line) => done(line));
    lines.once('close', () => done(undefined));
  });
}

/**
 * One line typed at a hidden prompt (FR-07.04): stdin in raw mode, nothing echoed, Backspace
 * taking a character back, Enter ending it and Ctrl+C or Ctrl+D with nothing typed cancelling it.
 */
function readHidden(prompt: string): Promise<string | undefined> {
  const input = process.stdin;
  if (!input.isTTY) return Promise.resolve(undefined);
  process.stderr.write(prompt);
  return new Promise((resolve) => {
    let typed = '';
    const done = (value: string | undefined): void => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write('\n');
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') return done(typed);
        if (char === '\u0003' || (char === '\u0004' && typed === '')) return done(undefined);
        if (char === '\u007f' || char === '\b') typed = typed.slice(0, -1);
        else if (char >= ' ') typed += char;
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

export function processIo(): Io {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    cwd: process.cwd(),
    homedir: homedir(),
    isTerminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
    terminal: { input: process.stdin, output: process.stdout },
    readLine: (timeoutMs) => readOneLine(timeoutMs),
    // Quiet, so a `--json` answer stays one object; the daemon's own log says the rest. A daemon
    // started here is the one `assign` asked for, so it stops itself when quiet (P30 point 6).
    startDaemon: async (ctx) => {
      const { detach } = await import('./daemon.js');
      await detach({ ...ctx, io: { ...ctx.io, stdout: () => undefined } }, { idleStop: true });
    },
    openUi: async (ctx, folder, session) => {
      const { openUiWindow } = await import('../ui/launch.js');
      await openUiWindow({ home: ctx.home.dir, folder, env: ctx.io.env, session });
    },
    readSecret: (prompt) => readHidden(prompt),
    readAll: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
    signals: (handler) => {
      let stopping = false;
      const listener = (signal: NodeJS.Signals): void => {
        if (stopping) process.exit(EXIT.interrupted);
        stopping = true;
        handler(signal);
      };
      process.on('SIGINT', listener);
      process.on('SIGTERM', listener);
      return () => {
        process.off('SIGINT', listener);
        process.off('SIGTERM', listener);
      };
    },
  };
}

/**
 * The few commands a newcomer needs, shown above the full list in `--help` (R05 m5); the
 * example task is not a developer's job on purpose.
 */
export const START_HERE: readonly [string, string][] = [
  [COMMAND, 'open the UI: watch your agents and their work'],
  [`${COMMAND} assign "<job>"`, 'give a job to an agent; it runs in the background'],
  [`${COMMAND} status`, "what's running, what's done and what waits for you"],
  [`${COMMAND} doctor`, 'check this machine and your agent tools'],
  [`${COMMAND} guide`, `for agents; \`guide jobs\` is the short one, for handing out jobs`],
];

/** The example under the "start here" block. */
const START_EXAMPLE = `e.g. ${COMMAND} assign "sum up notes.md in SUMMARY.md"`;

/**
 * The full list's groups in `--help`, in order (R05 m5); a command not named here goes under
 * "More" at the end.
 */
export const HELP_GROUPS: readonly [string, readonly string[]][] = [
  [
    'Work',
    [
      'assign',
      'later',
      'ask',
      'task',
      'wait',
      'goal',
      'plan',
      'inbox',
      'answer',
      'message',
      'outputs',
      'watch',
    ],
  ],
  [
    'Look',
    [
      'status',
      'checkup',
      'tree',
      'here',
      'takeover',
      'leave',
      'join',
      'ui',
      'stats',
      'history',
      'ledger',
      'analyze',
    ],
  ],
  [
    'Your team',
    [
      'create',
      'setups',
      'setup',
      'person',
      'rule',
      'process',
      'on',
      'sleep',
      'off',
      'retire',
      'handoff',
      'pause',
      'fire',
      'review',
      'rate',
    ],
  ],
  [
    'Code and projects',
    ['diff', 'second-opinion', 'merge', 'undo', 'worktree', 'project', 'helpers', 'browser'],
  ],
  [
    'Setup and limits',
    ['init', 'doctor', 'check', 'lane', 'limit', 'grant', 'revoke', 'credential', 'mods', 'sync'],
  ],
  ['Running', ['daemon', 'stop', 'resume', 'update']],
  ['Used by agents', ['report', 'request', 'escalate', 'lesson']],
];

const MORE_GROUP = 'More';

/**
 * The commands `--help` lists (P19 point 11); `--help all` lists the rest. Every command works
 * either way.
 */
export const HELP_CORE: readonly string[] = [
  'ui',
  'assign',
  'wait',
  'task',
  'diff',
  'merge',
  'undo',
  'status',
  'doctor',
  'stop',
  'answer',
  'inbox',
  'here',
];

/** The group heading a top-level command goes under in `--help`. */
function helpGroupOf(name: string): string {
  return `${HELP_GROUPS.find(([, names]) => names.includes(name))?.[0] ?? MORE_GROUP}:`;
}

/** The "start here" block, as the program's description. */
function startHere(): string {
  const width = Math.max(...START_HERE.map(([command]) => command.length));
  const rows = START_HERE.map(([command, what]) => `  ${command.padEnd(width)}  ${what}`);
  return [
    'Run your coding agents as one team.',
    '',
    'Start here:',
    ...rows,
    `  ${START_EXAMPLE}`,
  ].join('\n');
}

export type InitLoader = () => Promise<CommandSpec>;

export function buildProgram(io: Io, commands: CommandSpec[], loadInit?: InitLoader): Command {
  const order = [...HELP_GROUPS.map(([group]) => `${group}:`), `${MORE_GROUP}:`];
  const program = new Command(COMMAND)
    .description(startHere())
    .version(appVersion(), '-V, --version', 'print the version')
    .helpOption('-h, --help', 'show help')
    .option(
      '--colony <name or path>',
      `use this colony: a name in the nest or a folder (default: $${COLONY_ENV}, then ${DEFAULT_COLONY})`,
    )
    .option('--safe', 'start with only the built-in parts')
    .option('--json', 'print machine-readable output (JSON) instead of text')
    .option('--debug', 'add the stack to errors')
    .exitOverride()
    .showSuggestionAfterError(true)
    .configureHelp({
      showGlobalOptions: true,
      // The top level lists the few core commands, or all of them for `--help all` (P19 point 11).
      visibleCommands(this: Help, cmd: Command): Command[] {
        const all = Help.prototype.visibleCommands.call(this, cmd);
        if (cmd.parent || cmd.getOptionValue(HELP_ALL) === true) return all;
        return all.filter((one) => one.name() === 'help' || HELP_CORE.includes(one.name()));
      },
      groupItems<T extends Command | Option>(
        this: Help,
        unsorted: T[],
        visible: T[],
        getGroup: (item: T) => string,
      ): Map<string, T[]> {
        const groups = new Map<string, T[]>();
        for (const item of unsorted) groups.set(getGroup(item), []);
        for (const item of visible) {
          const heading = getGroup(item);
          groups.set(heading, [...(groups.get(heading) ?? []), item]);
        }
        const rank = (heading: string): number => {
          const at = order.indexOf(heading);
          return at === -1 ? (heading === 'Commands:' ? order.length : -1) : at;
        };
        const place = (heading: string, item: T): number =>
          item instanceof Command
            ? (HELP_GROUPS.find(([group]) => `${group}:` === heading)?.[1].indexOf(item.name()) ??
              0)
            : 0;
        return new Map(
          [...groups]
            .sort(([a], [b]) => rank(a) - rank(b))
            .map(([heading, items]) => [
              heading,
              [...items].sort((a, b) => place(heading, a) - place(heading, b)),
            ]),
        );
      },
    })
    .configureOutput({
      writeOut: io.stdout,
      writeErr: io.stderr,
      outputError: () => undefined,
    })
    .addHelpText(
      'after',
      `\n\`${COMMAND} --help all\` lists every command; \`${COMMAND} <command> --help\` shows one.\nTo use only cheap models: \`${COMMAND} lane cap all cheap\`.`,
    );
  // The ant mark tops the main help on an interactive terminal only (P37).
  if (io.isTerminal) {
    const out = io.terminal?.output as LogoStream | undefined;
    program.addHelpText('before', `${renderAnsiLogo(io.env, out ?? { isTTY: true })}\n`);
  }

  for (const spec of commands) {
    addCommand(program, spec, io, loadInit).helpGroup(helpGroupOf(spec.name));
  }
  // The "Did you mean" for an unknown command looks through every command, not just the few the short help lists.
  const hooked = program as unknown as { unknownCommand: () => void };
  const answerUnknown = hooked.unknownCommand.bind(program);
  hooked.unknownCommand = (): void => {
    const was = program.getOptionValue(HELP_ALL);
    program.setOptionValue(HELP_ALL, true);
    try {
      answerUnknown();
    } finally {
      program.setOptionValue(HELP_ALL, was);
    }
  };
  return program;
}

/**
 * The error for a word that is none of a command's subcommands (`antctl flow lst`): it says so,
 * names the nearest one when there is one, and lists the subcommands there are. Exit 2, as any
 * usage error; it is raised before anything is set up, so no colony is made by it.
 */
function notASubcommand(command: Command, word: string): UsageError {
  const path: string[] = [];
  for (let at: Command | null = command; at?.parent; at = at.parent) path.unshift(at.name());
  const names = command.commands.flatMap((child) => [child.name(), ...child.aliases()]);
  const near = suggestions(word, names).replace(/^\n/, ' ');
  const list = command.commands.map((child) => child.name()).join(', ');
  const where = path.join(' ');
  // `lane toggle` was taken out; a call from before says what does the same.
  if (where === 'lane' && word === 'toggle') {
    return new UsageError(`there's no ${where} ${word}`, {
      fix: `use \`${COMMAND} lane pause <lane>\` or \`${COMMAND} lane resume <lane>\``,
    });
  }
  return new UsageError(`'${word}' isn't one of ${where}'s commands${near}: ${list}`, {
    fix: `see \`${COMMAND} ${where} --help\``,
  });
}

/** Adds `spec` and its own subcommands under `parent`. */
function addCommand(parent: Command, spec: CommandSpec, io: Io, loadInit?: InitLoader): Command {
  const sub = parent.command(spec.name, { hidden: spec.hidden === true }).description(spec.summary);
  spec.configure?.(sub);
  const children = spec.subcommands ?? [];
  for (const child of children) addCommand(sub, child, io, loadInit);
  // A command with only subcommands takes no word of its own: a word that is none of them is
  // answered as a wrong subcommand (notASubcommand), not as too many arguments.
  const onlySubcommands = children.length > 0 && sub.registeredArguments.length === 0;
  if (onlySubcommands) sub.allowExcessArguments(true);
  sub.action(async (...actionArgs: unknown[]) => {
    const command = actionArgs.at(-1) as Command;
    const args = actionArgs.slice(0, -2);
    if (onlySubcommands && command.args.length > 0) throw notASubcommand(command, command.args[0]!);
    const options = command.optsWithGlobals<GlobalOptions>();
    await setUpOnFirstRun(spec, options, io, loadInit);
    const need =
      typeof spec.terminal === 'function' ? spec.terminal(args, command.opts()) : spec.terminal;
    const guard = options.json && need?.kind !== 'holds' ? jsonOnly(io) : undefined;
    let failed = true;
    try {
      const ctx = contextFor(options, guard?.io ?? io);
      // What waits for the owner that went to the calling session (P42 point 4), and when it was
      // last active (P46 point 1).
      if (spec.needsHome) {
        let top = command;
        while (top.parent?.parent) top = top.parent;
        await (await import('./banner.js')).printBanner(ctx, top.name());
      }
      await spec.run(ctx, args, command.opts(), command);
      failed = false;
    } finally {
      guard?.flush(failed);
    }
  });
  return sub;
}

/** True when `text` is JSON, or JSON lines (one value per non-empty line). */
export function isJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    // Maybe JSON lines.
  }
  return trimmed.split(/\r?\n/).every((line) => {
    if (line.trim() === '') return true;
    try {
      JSON.parse(line);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * `--json` for every command (R05 decision 7, M9): what a command prints as JSON passes straight
 * through, so a command that streams JSON lines still streams; text it prints is held back and
 * printed at its end as one JSON object, `{"lines": [...]}`, so stdout always parses. Text after
 * JSON was printed goes to stderr instead, so the JSON stays whole.
 */
function jsonOnly(io: Io): { io: Io; flush: (failed: boolean) => void } {
  let held = '';
  let printedJson = false;
  return {
    io: {
      ...io,
      stdout: (text) => {
        if (held === '' && isJsonText(text)) {
          printedJson ||= text.trim() !== '';
          io.stdout(text);
        } else held += text;
      },
    },
    flush: (failed) => {
      if (held === '') return;
      const lines = held.replace(/\r?\n$/, '').split(/\r?\n/);
      held = '';
      if (printedJson || failed) io.stderr(lines.map((line) => `${line}\n`).join(''));
      else io.stdout(`${JSON.stringify({ lines }, null, 2)}\n`);
    },
  };
}

async function setUpOnFirstRun(
  spec: CommandSpec,
  options: GlobalOptions,
  io: Io,
  loadInit?: InitLoader,
): Promise<void> {
  if (!spec.needsHome) return;
  const home = resolveHome({ flag: options.colony, env: io.env, cwd: io.cwd, homedir: io.homedir });
  useColony(home.dir);
  if (homeIsSetUp(home.dir)) return;
  if (home.source !== 'default') {
    throw new AppError(`no colony at ${home.dir}`, {
      fix: `set one up with \`${COMMAND} init --colony ${home.given ?? home.dir}\``,
    });
  }
  const initSpec = loadInit ? await loadInit() : (await import('./init.js')).initCommand;
  await setUpQuietly(contextFor({ ...options, json: false }, io), initSpec);
}

/**
 * The automatic first run (P30 point 4, agy's adjustment 3): sets the folder up as `init` does,
 * asks nothing, and prints one welcome line and the one next step to stderr, never stdout, so a
 * `--json` call's stdout holds only its JSON from the first call. The checks go to `doctor`; what
 * init printed is shown (on stderr) only when the set-up failed.
 */
export async function setUpQuietly(ctx: Context, initSpec: CommandSpec): Promise<void> {
  // Said at once: nothing else comes until it is done.
  ctx.io.stderr(`setting up ${COMMAND}, about 10 seconds…\n`);
  let held = '';
  const quiet: Context = {
    ...ctx,
    json: false,
    io: { ...ctx.io, stdout: (text) => (held += text), isTerminal: false },
  };
  try {
    await initSpec.run(quiet, [], {});
  } catch (error) {
    if (held !== '') ctx.io.stderr(held);
    throw error;
  }
  ctx.io.stderr(`welcome to ${PRODUCT_NAME}: set up in ${ctx.home.dir}\n`);
  ctx.io.stderr(
    `next: ${COMMAND} assign "<job>" (\`${COMMAND} doctor\` checks your agent tools)\n`,
  );
}

function contextFor(options: GlobalOptions, io: Io): Context {
  const home = resolveHome({ flag: options.colony, env: io.env, cwd: io.cwd, homedir: io.homedir });
  useColony(home.dir);
  let settings: Promise<Settings> | undefined;
  return {
    io,
    home,
    safe: options.safe ?? false,
    json: options.json ?? false,
    debug: options.debug ?? false,
    caller: () => resolveCaller(io.env),
    settings: () =>
      (settings ??= loadSettings(home.dir).then(({ settings: loaded, error }) => {
        if (error) io.stderr(`warning: using the default settings: ${error.message}\n`);
        return loaded;
      })),
  };
}

/** Output and terminal that go nowhere: for parsing a call without running it. */
export function quietIo(): Io {
  return { stdout: () => undefined, stderr: () => undefined, env: {}, cwd: '.', homedir: '.' };
}

/**
 * True when `argv` names no subcommand, only global options: `antctl` alone, or with `--colony`,
 * `--safe`, `--json` or `--debug`. In a terminal that opens the UI (FR-17.01).
 */
export function namesNoCommand(argv: readonly string[]): boolean {
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--safe' || arg === '--json' || arg === '--debug' || arg.startsWith('--colony=')) {
      continue;
    }
    if (arg === '--colony' && at + 1 < argv.length) {
      at++;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * A failure as `--json` prints it (FR-15.27): one object with the error's kind, its plain message,
 * how to fix it and the exit code, which stays as without `--json`.
 */
function jsonError(io: Io, error: string, message: string, exit: ExitCode, fix?: string): void {
  io.stdout(`${JSON.stringify({ error, message, ...(fix ? { fix } : {}), exit })}\n`);
}

/** An error's kind from its exit code, for `--json`. */
function errorKind(exit: ExitCode): string {
  return exit === EXIT.usage ? 'usage' : exit === EXIT.refused ? 'refused' : 'failed';
}

/** Runs one `antctl` call against `commands` and returns its exit code. Never throws. */
export async function runMain(
  argv: string[],
  io: Io,
  commands: CommandSpec[],
  loadInit?: InitLoader,
): Promise<ExitCode> {
  const json = argv.includes('--json');
  let printed = false;
  const out: Io = json
    ? {
        ...io,
        stdout: (text) => {
          if (text.trim() !== '') printed = true;
          io.stdout(text);
        },
      }
    : io;
  const program = buildProgram(out, commands, loadInit);
  const consoleSpec = commands.find((spec) => spec.name === 'ui');
  // `--help all` shows every command (P19 point 11).
  const all = asksHelpAll(argv);
  if (all) program.setOptionValue(HELP_ALL, true);
  const given = all
    ? [...argv.filter((word) => word !== 'all' && word !== 'help'), '--help']
    : io.isTerminal === true && consoleSpec && namesNoCommand(argv)
      ? [...argv, consoleSpec.name]
      : argv;
  try {
    await program.parseAsync(given, { from: 'user' });
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return EXIT.ok;
      if (error.code === 'commander.help') return EXIT.usage;
      const what = error.message.replace(/^error: /, '');
      const fix = `see \`${COMMAND} --help\``;
      // Under `--json` a failure prints only its JSON error (P30 point 4).
      if (json && !printed) jsonError(io, 'usage', what, EXIT.usage, fix);
      else io.stderr(`${errorLine(new UsageError(what, { fix }))}\n`);
      return EXIT.usage;
    }
    if (error instanceof QuietExit) return error.exitCode;
    const debug = argv.includes('--debug');
    // Under `--json` a failure prints only its JSON error, no text line after it (P30 point 4).
    const jsonErrored = json && !printed;
    if (jsonErrored) {
      const what = error instanceof Error ? error.message : String(error);
      const exit = error instanceof AppError ? error.exitCode : EXIT.failed;
      const kind = error instanceof AppError ? errorKind(exit) : 'unexpected';
      jsonError(io, kind, what, exit, error instanceof AppError ? error.fix : undefined);
    }
    if (jsonErrored) {
      // Nothing more.
    } else if (error instanceof AppError) {
      io.stderr(`${errorLine(error)}\n`);
    } else {
      const what = error instanceof Error ? error.message : String(error);
      const fix = debug ? undefined : 'run again with --debug to see where it failed';
      io.stderr(`${errorLine(new AppError(what, fix ? { fix } : {}))}\n`);
    }
    if (debug && error instanceof Error && error.stack) io.stderr(`${error.stack}\n`);
    return error instanceof AppError ? error.exitCode : EXIT.failed;
  }
}
