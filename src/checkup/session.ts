// The line a session is told once after a command (as the first-run offer is): only an agent
// session you work in, outside every run, and again only when a suggestion is there that it wasn't
// told of. It never fails a command and prints nothing when it can't tell.
import os from 'node:os';
import { homeIsSetUp, ledgerFile, resolveHome } from '../home/home.js';
import { RUN_TOKEN_ENV } from '../name.js';
import { envValue } from '../proc/env.js';
import { agentProgram, foundSession, terminalOf, type FoundSession } from '../sessions/outside.js';
import { commandOf } from '../sync/offer.js';

/** These show the line themselves, or aren't a session's work. */
const NONE = new Set([
  'status',
  'here',
  'checkup',
  'ui',
  'ledger',
  'wait',
  'update',
  'leave',
  'join',
  'init',
  'help',
]);

/**
 * What this session is known by from one command to the next: its tool's own id or process, else
 * the tool's process among this one's parents, else its terminal; undefined when there's none, as
 * the calling shell is another one every time.
 */
async function steadyKey(
  found: FoundSession,
  env: NodeJS.ProcessEnv,
  chain: (() => Promise<{ pid: number; name: string }[]>) | undefined,
): Promise<string | undefined> {
  if (found.key !== `${found.tool}:${process.ppid}`) return found.key;
  try {
    const { ownProcessChain, programName } = await import('../proc/tree.js');
    const match = agentProgram(found.tool);
    const parent = (await (chain ?? ownProcessChain)()).find((one) =>
      match.test(programName(one.name)),
    );
    if (parent) return `${found.tool}:${parent.pid}`;
  } catch {
    // The terminal then.
  }
  const terminal = terminalOf(env);
  return terminal === null ? undefined : `${found.tool}:terminal:${terminal}`;
}

export async function checkupAtEnd(
  argv: readonly string[],
  io: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    stderr: (text: string) => void;
    processChain?: () => Promise<{ pid: number; name: string }[]>;
  } = { env: process.env, cwd: process.cwd(), stderr: (text) => void process.stderr.write(text) },
): Promise<void> {
  try {
    if (argv.some((arg) => ['--json', '-h', '--help', '-V', '--version'].includes(arg))) return;
    const { name, colony } = commandOf(argv);
    if (name === undefined || NONE.has(name)) return;
    if (envValue(io.env, RUN_TOKEN_ENV)) return;
    const found = foundSession(io.env, process.ppid);
    if (found.tool === 'shell') return;
    const home = resolveHome({ flag: colony, env: io.env, cwd: io.cwd, homedir: os.homedir() });
    if (!homeIsSetUp(home.dir)) return;
    const [{ loadSettings }, { openLedger }, { resolveCaller }, run, { sessionLine }] =
      await Promise.all([
        import('../settings/settings.js'),
        import('../ledger/ledger.js'),
        import('../cli/caller.js'),
        import('./kept.js'),
        import('./line.js'),
      ]);
    const { settings } = await loadSettings(home.dir);
    if (!settings.deliverQuestions || settings.checkup.everyDays === 0) return;
    const ledger = await openLedger(ledgerFile(home.dir), {
      caller: resolveCaller(io.env),
      busyTimeoutMs: 200,
      quietAttribution: true,
    });
    try {
      const caller = ledger.verifiedCaller;
      if (caller.kind !== 'local' || caller.desk !== undefined) return;
      const shown = run.visible(
        (await run.readState(ledger)).list,
        await run.answers(ledger),
        settings.checkup.jobs,
      );
      if (shown.length === 0) return;
      const key = await steadyKey(found, io.env, io.processChain);
      if (key === undefined) return;
      const cursor = `checkup-told:${key}`;
      const told = new Set(((await ledger.cursor(cursor)) ?? '').split(' ').filter(Boolean));
      if (shown.every((one) => told.has(one.id))) return;
      const { coreCaller } = await import('../cli/caller.js');
      // What it was told before stays told, also while that is off the list.
      const all = new Set([...told, ...shown.map((one) => one.id)]);
      await ledger.as(coreCaller()).setCursor(cursor, [...all].join(' '));
      io.stderr(`${sessionLine(shown.length)}\n`);
    } finally {
      await ledger.close();
    }
  } catch {
    // No line then.
  }
}
