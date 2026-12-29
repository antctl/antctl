// The help table (P20 phase 1, P21 part 3): every command's `--help` text and the top-level names,
// written into `dist/cli/help-table.json` by the build from the compiled Commander program, so the
// table can't drift from it. `antctl --help`, `antctl <command> --help`, `antctl help [command]`,
// a bare `antctl` outside a terminal and an unknown command print from it without importing
// `main.ts` or any command module. This module imports only `errors.ts` (dependency-free) at run
// time; Commander is a type import. A missing table (running from `src/`)
// or any call shape not covered here returns undefined, and the caller takes the full path.
import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import type { CommandSpec } from './context.js';
import { EXIT, UsageError, errorLine, type ExitCode } from '../errors.js';
import { LOGO_WIDTH, renderAnsiLogo, type LogoStream } from '../logo.js';

/**
 * The option value a program carries while it shows every command (`--help all`); without it the
 * top-level list shows only the few a newcomer needs (P19 point 11). Set by the build, and by
 * `runMain` for `--help all`; never by a user's option.
 */
export const HELP_ALL = 'helpAll';

/** Whether `argv` is `--help all`, `-h all` or `help all`, global options aside. */
export function asksHelpAll(argv: readonly string[]): boolean {
  const rest: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--safe' || arg === '--json' || arg === '--debug' || arg.startsWith('--colony=')) {
      continue;
    }
    if (arg === '--colony') {
      at++;
      continue;
    }
    rest.push(arg);
  }
  return rest.length === 2 && rest[1] === 'all' && ['--help', '-h', 'help'].includes(rest[0]!);
}

/** Terminal widths below this, or a text that wraps above it, are not stored (the full path runs). */
const BASE_WIDTH = 80;
/** The width the "wide" text is rendered at. */
const WIDE_WIDTH = 1000;

/**
 * One help text. `t` is the text as Commander prints it at width 80 (a pipe, or an 80-column
 * terminal). When the text wraps differently on wider terminals, `w` is the text for widths from
 * `from` up and terminals between 81 and `from - 1` columns use the full path; without `w` the
 * text is the same at every width of 80 and over.
 */
interface HelpText {
  t: string;
  w?: string;
  from?: number;
}

/**
 * When a call is a read, as the thin client reads it (P25): `true` always, `false` never;
 * `unless` a read unless one of the options is given; `only` a read only when one of them is
 * given (and none of `unless`); `noArgs` a read only with nothing after the command; `maxArgs` a read with at most that many arguments.
 */
export type ReadsSpec =
  | boolean
  | { unless: string[] }
  | { only: string[]; unless?: string[] }
  | { noArgs: true }
  | { maxArgs: number };

export interface HelpNode {
  help: HelpText;
  /** Absent: never a read. */
  reads?: ReadsSpec;
  aliases?: string[];
  commands?: Record<string, HelpNode>;
}

/** The file's content. */
export interface HelpTable {
  version: 1;
  /** The command name, for the unknown-command line. */
  command: string;
  root: HelpText;
  /** The top-level help with every command (`--help all`). */
  rootAll?: HelpText;
  /** The visible top-level names and aliases, in Commander's order. */
  names: string[];
  /** Every top-level name and alias, for "Did you mean" (the list above shows only a few). */
  allNames?: string[];
  commands: Record<string, HelpNode>;
}

/** Commander's help text for `command` at `width` columns, exactly as `--help` writes it. */
function render(command: Command, width: number): string {
  let out = '';
  command.configureHelp({ ...command.configureHelp(), helpWidth: width });
  command.configureOutput({
    writeOut: (text) => {
      out += text;
    },
  });
  command.outputHelp();
  return out;
}

function helpTextOf(command: Command): HelpText {
  const t = render(command, BASE_WIDTH);
  const wide = render(command, WIDE_WIDTH);
  if (wide === t) return { t };
  let from = BASE_WIDTH + 1;
  for (let width = WIDE_WIDTH - 1; width > BASE_WIDTH; width--) {
    if (render(command, width) !== wide) {
      from = width + 1;
      break;
    }
  }
  return { t, w: wide, from };
}

/**
 * A command's `reads` as data: its `readsSpec`, else `true` when `reads` is true. A `reads`
 * function without a `readsSpec` is left out (never a read here), so the two can only differ
 * towards running the call locally.
 */
function readsOf(spec: CommandSpec | undefined): ReadsSpec | undefined {
  if (spec === undefined) return undefined;
  if (spec.readsSpec !== undefined) return spec.readsSpec;
  return spec.reads === true ? true : undefined;
}

function nodeOf(command: Command, spec?: CommandSpec): HelpNode {
  const node: HelpNode = { help: helpTextOf(command) };
  const reads = readsOf(spec);
  if (reads !== undefined) node.reads = reads;
  if (command.aliases().length > 0) node.aliases = command.aliases();
  if (command.commands.length > 0) {
    node.commands = Object.fromEntries(
      command.commands.map((child) => [
        child.name(),
        nodeOf(
          child,
          spec?.subcommands?.find((one) => one.name === child.name()),
        ),
      ]),
    );
  }
  return node;
}

/** The table for `program` (the build calls this with the compiled program). */
export function buildHelpTable(program: Command, specs: readonly CommandSpec[] = []): HelpTable {
  const names: string[] = [];
  for (const command of program.createHelp().visibleCommands(program)) {
    names.push(command.name());
    if (command.alias()) names.push(command.alias()!);
  }
  const root = helpTextOf(program);
  // The same program with every command listed (P19 point 11).
  program.setOptionValue(HELP_ALL, true);
  const allNames: string[] = [];
  for (const command of program.createHelp().visibleCommands(program)) {
    allNames.push(command.name());
    if (command.alias()) allNames.push(command.alias()!);
  }
  const rootAll = helpTextOf(program);
  program.setOptionValue(HELP_ALL, false);
  return {
    version: 1,
    command: program.name(),
    root,
    rootAll,
    names,
    allNames,
    commands: Object.fromEntries(
      program.commands.map((child) => [
        child.name(),
        nodeOf(
          child,
          specs.find((one) => one.name === child.name()),
        ),
      ]),
    ),
  };
}

/** Where the process writes, and how wide each stream is (undefined when it isn't a terminal). */
export interface HelpStreams {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdoutColumns: number | undefined;
  stderrColumns: number | undefined;
  stdoutStream?: LogoStream;
  env?: NodeJS.ProcessEnv;
}

export function processStreams(): HelpStreams {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stdoutColumns: process.stdout.isTTY ? (process.stdout.columns ?? BASE_WIDTH) : undefined,
    stderrColumns: process.stderr.isTTY ? (process.stderr.columns ?? BASE_WIDTH) : undefined,
    stdoutStream: process.stdout,
    env: process.env,
  };
}

let loaded: { table: HelpTable | undefined } | undefined;

/** The build's table, read once per process (the help path and the thin client share it). */
export function loadTable(): HelpTable | undefined {
  if (loaded) return loaded.table;
  let table: HelpTable | undefined;
  try {
    const parsed = JSON.parse(
      readFileSync(new URL('./help-table.json', import.meta.url), 'utf8'),
    ) as HelpTable;
    table = parsed.version === 1 ? parsed : undefined;
  } catch {
    table = undefined;
  }
  loaded = { table };
  return table;
}

/** The text at `columns` (undefined: not a terminal), or undefined when it needs the full path. */
function textAt(help: HelpText, columns: number | undefined): string | undefined {
  if (columns === undefined || columns === BASE_WIDTH) return help.t;
  if (help.w === undefined) return columns > BASE_WIDTH ? help.t : undefined;
  return columns >= (help.from ?? BASE_WIDTH + 1) ? help.w : undefined;
}

/** What a call asks for, as far as the table can tell. */
type Ask =
  | { kind: 'help'; node: HelpNode | undefined; stderr: boolean; all?: boolean }
  | { kind: 'unknown'; name: string }
  | undefined;

function findChild(nodes: Record<string, HelpNode>, name: string): HelpNode | undefined {
  return nodes[name] ?? Object.values(nodes).find((node) => node.aliases?.includes(name) === true);
}

/**
 * Reads `argv` the way Commander would for the calls the table answers: global options, then a
 * command path, with `--help` / `-h` or a leading `help`. Anything else is undefined.
 */
function ask(argv: readonly string[], table: HelpTable, isTerminal: boolean): Ask {
  if (asksHelpAll(argv)) return { kind: 'help', node: undefined, stderr: false, all: true };
  let nodes: Record<string, HelpNode> | undefined = table.commands;
  let node: HelpNode | undefined;
  let sawHelp = false;
  let sawCommand = false;
  let helpCommand = false;
  let unknown: string | undefined;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--') return undefined;
    if (arg === '--safe' || arg === '--json' || arg === '--debug' || arg.startsWith('--colony=')) {
      continue;
    }
    if (arg === '--colony') {
      if (++at >= argv.length) return undefined;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      sawHelp = true;
      continue;
    }
    if (arg.startsWith('-')) {
      // An option of a command: fine after a command with no subcommands, since `--help` still wins.
      if (
        sawCommand &&
        unknown === undefined &&
        node !== undefined &&
        node.commands === undefined
      ) {
        continue;
      }
      return undefined;
    }
    if (unknown !== undefined) continue;
    if (!sawCommand) {
      sawCommand = true;
      if (arg === 'help') {
        helpCommand = true;
        continue;
      }
      node = findChild(table.commands, arg);
      if (node === undefined) unknown = arg;
      else nodes = node.commands;
      continue;
    }
    if (helpCommand && node === undefined && nodes === table.commands) {
      // `antctl help <command>`: the first name after `help`.
      node = findChild(table.commands, arg);
      if (node === undefined) return undefined;
      nodes = node.commands;
      continue;
    }
    if (helpCommand) continue; // `help` shows its first name only
    if (node === undefined) return undefined;
    if (nodes !== undefined) {
      // A command with subcommands: the next word must be one of them.
      const child = findChild(nodes, arg);
      if (child === undefined) return undefined;
      node = child;
      nodes = child.commands;
    }
    // A command with none: its arguments, ignored when showing its help.
  }
  if (helpCommand) return sawHelp ? undefined : { kind: 'help', node, stderr: false };
  if (unknown !== undefined) {
    return sawHelp
      ? { kind: 'help', node: undefined, stderr: false }
      : { kind: 'unknown', name: unknown };
  }
  if (!sawCommand) {
    // No command: `--help` prints the list; with nothing else a terminal opens the UI (the
    // full path), and a pipe gets the list on stderr with the usage exit.
    if (sawHelp) return { kind: 'help', node: undefined, stderr: false };
    return isTerminal ? undefined : { kind: 'help', node: undefined, stderr: true };
  }
  return sawHelp ? { kind: 'help', node, stderr: false } : undefined;
}

/**
 * Answers `argv` from the help table when it asks only for help or names an unknown command,
 * returning the exit code; undefined when the table is missing or the call needs the full path.
 */
export function helpFromTable(
  argv: readonly string[],
  isTerminal: boolean,
  streams: HelpStreams = processStreams(),
): ExitCode | undefined {
  const table = loadTable();
  if (table === undefined) return undefined;
  const asked = ask(argv, table, isTerminal);
  if (asked === undefined) return undefined;
  if (asked.kind === 'unknown') {
    const what = `unknown command '${asked.name}'${suggestions(asked.name, table.allNames ?? table.names)}`;
    const fix = `see \`${table.command} --help\``;
    streams.stderr(`${errorLine(new UsageError(what, { fix }))}\n`);
    if (argv.includes('--json')) {
      streams.stdout(
        `${JSON.stringify({ error: 'usage', message: what, fix, exit: EXIT.usage })}\n`,
      );
    }
    return EXIT.usage;
  }
  const columns = asked.stderr ? streams.stderrColumns : streams.stdoutColumns;
  if (asked.all && table.rootAll === undefined) return undefined;
  const text = textAt(
    asked.node === undefined ? (asked.all ? table.rootAll! : table.root) : asked.node.help,
    columns,
  );
  if (text === undefined) return undefined;
  // The ant mark tops the main help on an interactive terminal only (P37), never on pipes or a command's help.
  const showLogo =
    asked.node === undefined &&
    !asked.stderr &&
    streams.stdoutStream?.isTTY === true &&
    columns !== undefined &&
    columns >= LOGO_WIDTH;
  const out = showLogo
    ? `${renderAnsiLogo(streams.env, streams.stdoutStream)}

${text}`
    : text;
  (asked.stderr ? streams.stderr : streams.stdout)(out);
  return asked.stderr ? EXIT.usage : EXIT.ok;
}

/** Commander's "Did you mean" for `word` among `candidates` (its suggestSimilar, as the message adds it). */
export function suggestions(word: string, candidates: readonly string[]): string {
  const maxDistance = 3;
  const distance = (a: string, b: string): number => {
    if (Math.abs(a.length - b.length) > maxDistance) return Math.max(a.length, b.length);
    const d: number[][] = [];
    for (let i = 0; i <= a.length; i++) d[i] = [i];
    for (let j = 0; j <= b.length; j++) d[0]![j] = j;
    for (let j = 1; j <= b.length; j++) {
      for (let i = 1; i <= a.length; i++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
          d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
        }
      }
    }
    return d[a.length]![b.length]!;
  };
  let similar: string[] = [];
  let best = maxDistance;
  for (const candidate of new Set(candidates)) {
    if (candidate.length <= 1) continue;
    const apart = distance(word, candidate);
    const length = Math.max(word.length, candidate.length);
    if ((length - apart) / length > 0.4) {
      if (apart < best) {
        best = apart;
        similar = [candidate];
      } else if (apart === best) similar.push(candidate);
    }
  }
  similar.sort((a, b) => a.localeCompare(b));
  if (similar.length > 1) return `\n(Did you mean one of ${similar.join(', ')}?)`;
  if (similar.length === 1) return `\n(Did you mean ${similar[0]}?)`;
  return '';
}
