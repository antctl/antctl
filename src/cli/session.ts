// The session a command comes from, when it comes from outside every run (P38 point 1, P46 point
// 1): recorded as a session of its own, with when it last called. Run by the commands that act on
// the folder's work (`assign`, `flow start`, `answer`, `stop`, `here`, `takeover`); a plain read
// doesn't record anything.
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import {
  agentProgram,
  foundSession,
  noteSession,
  sessionAt,
  touchActive,
  type Noted,
} from '../sessions/outside.js';
import type { Context } from './context.js';

/** The tool's own process among this one's parents, found once when a session is first seen. */
async function findAgent(ctx: Context, tool: string): Promise<number | null> {
  const match = agentProgram(tool);
  try {
    const chain = await (
      ctx.io.processChain ?? (await import('../proc/tree.js')).ownProcessChain
    )();
    const { programName } = await import('../proc/tree.js');
    return chain.find((one) => match.test(programName(one.name)))?.pid ?? null;
  } catch {
    return null;
  }
}

/** The shell the call was typed in, or whose script made it: this process's parent, but in Git Bash. */
async function shellPid(ctx: Context): Promise<number> {
  const { env } = ctx.io;
  // An agent tool's session is known by its own id or process.
  if (process.platform !== 'win32' || foundSession(env, process.ppid).tool !== 'shell') {
    return process.ppid;
  }
  const { msysShell } = await import('../proc/tree.js');
  return (await msysShell(env)) ?? process.ppid;
}

/**
 * The calling session, noted in the ledger; undefined for a call from a run, a desk, or a read-only
 * ledger. A session that left antctl stays left and isn't noted as active (P48 point 6, 7); with
 * `join` (a command that starts new work, P48 point 3) it joins again and says so.
 */
export async function callingSession(
  ctx: Context,
  ledger: Ledger,
  options: { join?: boolean; say?: boolean } = {},
): Promise<Noted | undefined> {
  if (ctx.ledger) return undefined;
  const caller = ledger.verifiedCaller;
  if (caller.kind !== 'local' || caller.desk !== undefined) return undefined;
  const noted = await noteSession(ledger, ctx.io.cwd, {
    env: ctx.io.env,
    ppid: await shellPid(ctx),
    findPid: (tool) => findAgent(ctx, tool),
  });
  if (options.join !== true || noted.session.leftAt === null) return noted;
  await ledger.joinSession(noted.session.id);
  if (options.say !== false)
    ctx.io.stderr(`${COMMAND}: this session is back in ${COMMAND}
`);
  const session = (await ledger.session(noted.session.id)) ?? noted.session;
  return { session: await touchActive(ledger, session) };
}

/**
 * The session this call comes from when it is recorded already, left or not; nothing is recorded
 * (P48 point 7: `leave` never records a session just to leave it). Undefined for a call from a
 * run, a desk or a read-only ledger.
 */
export async function recordedSession(
  ctx: Context,
  ledger: Ledger,
): Promise<Noted['session'] | undefined> {
  if (ctx.ledger) return undefined;
  const caller = ledger.verifiedCaller;
  if (caller.kind !== 'local' || caller.desk !== undefined) return undefined;
  const found = foundSession(ctx.io.env, await shellPid(ctx));
  return sessionAt(ledger, await ledger.sessions({ live: true }), found.key, ctx.io.cwd);
}
