// The thin client (P25): a read command answered by the running daemon instead of loading the
// command and opening the ledger. `bin.ts` calls `tryThin` before the dispatcher; it returns the
// exit code (and whether the first-run offer may follow) when the daemon answered, or undefined and
// the command runs itself. It imports only
// node: modules, `name.ts`, the home and environment helpers, the daemon file, the raw pipe call
// and the help table (all dependency-free): no ledger, no valibot, no Commander, no dispatch.
import os from 'node:os';
import { removeDaemonFile, readDaemonFile, currentBuild } from '../daemon/daemon-file.js';
import { useColony } from '../adapters/facts.js';
import { resolveHome } from '../home/home.js';
import { ENV_PREFIX, RUN_TOKEN_ENV } from '../name.js';
import { PIPE_INTERFACE, rawCall } from '../pipe/raw.js';
import { envValue } from '../proc/env.js';
import { loadTable, type HelpNode, type HelpTable, type ReadsSpec } from './help-table.js';

/** How long the connection may take: a dead or hung pipe falls back fast. */
const CONNECT_MS = 150;
/** How long the answer may take once connected: a legitimate read can take a while. */
const ANSWER_MS = 10_000;

/** The variables besides the prefixed ones that a command reads. */
const PLAIN_ENV = new Set(['NO_COLOR', 'FORCE_COLOR', 'COLUMNS', 'TERM']);

/** How a call the daemon answered ended. */
export interface Thinned {
  code: number;
  /** The daemon says the folder may still be offered its first sync (`sync/offer.ts`). */
  offer: boolean;
  /** The daemon says a question waits for the owner: the session's banner may be due (`banner.ts`). */
  waits: boolean;
  /** The daemon says the check-up has suggestions: its line may be due (`checkup/session.ts`). */
  checkup: boolean;
}

/** What the thin client needs of a call. */
interface Call {
  node: HelpNode;
  options: Set<string>;
  positionals: string[];
  colony: string | undefined;
}

/** The node whose name or alias is `name`. */
function child(nodes: Record<string, HelpNode> | undefined, name: string): HelpNode | undefined {
  if (nodes === undefined) return undefined;
  return nodes[name] ?? Object.values(nodes).find((node) => node.aliases?.includes(name) === true);
}

/**
 * Reads `argv` minimally: the command path, the options given and the arguments after the path.
 * Undefined for a call the client never serves: stdin, `--safe`, help, version, `--`, no command.
 * An option's value counts as an argument, which only makes a call less likely to be a read; the
 * daemon checks the real parse and declines what isn't one.
 */
function parse(argv: readonly string[], table: HelpTable): Call | undefined {
  const options = new Set<string>();
  const positionals: string[] = [];
  let node: HelpNode | undefined;
  let nodes: Record<string, HelpNode> | undefined = table.commands;
  let colony: string | undefined;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--' || arg === '-') return undefined;
    if (['-h', '--help', '-V', '--version', '--safe'].includes(arg)) return undefined;
    if (arg === '--colony') {
      colony = argv[++at];
      if (colony === undefined) return undefined;
      continue;
    }
    if (arg.startsWith('--colony=')) {
      colony = arg.slice('--colony='.length);
      continue;
    }
    if (arg.startsWith('-')) {
      if (arg.endsWith('=-')) return undefined;
      options.add(arg.split('=', 1)[0]!);
      continue;
    }
    if (positionals.length === 0) {
      const next = child(nodes, arg);
      if (next !== undefined) {
        node = next;
        nodes = next.commands;
        continue;
      }
    }
    if (node === undefined) return undefined; // not a command of the table
    positionals.push(arg);
  }
  return node === undefined ? undefined : { node, options, positionals, colony };
}

/** True when `call` is a read by its node's spec. */
function isRead(call: Call): boolean {
  const spec: ReadsSpec | undefined = call.node.reads;
  if (spec === undefined || spec === false) return false;
  if (spec === true) return true;
  const given = (names: readonly string[]): boolean => names.some((name) => call.options.has(name));
  if ('noArgs' in spec) return call.positionals.length === 0;
  if ('maxArgs' in spec) return call.positionals.length <= spec.maxArgs;
  if ('only' in spec) return given(spec.only) && !given(spec.unless ?? []);
  return !given(spec.unless);
}

/** The caller's variables a command reads. */
function envSubset(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith(ENV_PREFIX) || PLAIN_ENV.has(upper)) out[key] = value;
  }
  return out;
}

async function thin(argv: readonly string[]): Promise<Thinned | undefined> {
  const table = loadTable();
  if (table === undefined) return undefined; // running from src/: no table, no build id
  const call = parse(argv, table);
  if (call === undefined || !isRead(call)) return undefined;

  const cwd = process.cwd();
  const home = resolveHome({
    flag: call.colony,
    env: process.env,
    cwd,
    homedir: os.homedir(),
  });
  useColony(home.dir);
  const file = readDaemonFile(home.dir);
  if (file === undefined) return undefined;
  const build = currentBuild();
  if (build === 'dev' || file.build !== build) return undefined;

  const stdoutTerminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const token = envValue(process.env, RUN_TOKEN_ENV);
  const result = await rawCall(
    file.pipe,
    {
      v: PIPE_INTERFACE,
      type: 'command',
      argv,
      cwd,
      env: envSubset(process.env),
      tty: {
        stdout: stdoutTerminal,
        stderr: process.stderr.isTTY === true,
        ...(stdoutTerminal && process.stdout.columns ? { columns: process.stdout.columns } : {}),
      },
      ...(token ? { token } : {}),
      build,
    },
    { connectMs: CONNECT_MS, answerMs: ANSWER_MS },
  );
  if (!result.ok) {
    // Nothing listens at the recorded address: the file is stale (unless a newer daemon wrote it).
    if (result.why === 'connect') removeDaemonFile(home.dir, file.pid);
    return undefined;
  }
  const { type, stdout, stderr, exitCode } = result.reply;
  if (
    type !== 'command' ||
    typeof stdout !== 'string' ||
    typeof stderr !== 'string' ||
    typeof exitCode !== 'number'
  ) {
    return undefined; // `fallback`, a refusal or anything else
  }
  if (stdout !== '') process.stdout.write(stdout);
  if (stderr !== '') process.stderr.write(stderr);
  return {
    code: exitCode,
    offer: result.reply.offer === true,
    waits: result.reply.waits === true,
    checkup: result.reply.checkup === true,
  };
}

/**
 * Runs `argv` through the daemon when it's a read and a daemon of this build serves the colony;
 * how it ended, or undefined when the command has to run itself. Never throws.
 */
export async function tryThin(argv: readonly string[]): Promise<Thinned | undefined> {
  try {
    return await thin(argv);
  } catch {
    return undefined;
  }
}
