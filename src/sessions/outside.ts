// The outside session behind a call (P38 point 1, FR-09, FR-11): the agent session you work in
// that runs antctl from outside every run. Every one is a session of its own (P46 point 1), with the
// time it last called antctl; what it starts hangs under it. A session is found
// from what its tool puts in the environment (a few variables, no process table read, so a call
// stays as fast as before), and its process is the one the tool names, else the calling shell's
// parent. A session is alive while its process is.
import path from 'node:path';
import type { Ledger, SessionRow } from '../ledger/ledger.js';

/** What the environment says about the session a call comes from. */
export interface FoundSession {
  /** `claude`, `codex`, ...; `shell` when no agent tool marks the environment. */
  tool: string;
  /** How the same session is recognised again: `<tool>:<process id or session id>`. */
  key: string;
  /** The tool's own process, when the environment names it or the shell's parent stands in. */
  pid: number | null;
}

/** Agent tools by the variables they set in the shells they start. */
const TOOLS: {
  tool: string;
  test: (env: NodeJS.ProcessEnv) => boolean;
  /** The session's own id, when the tool gives one. */
  id?: (env: NodeJS.ProcessEnv) => string | undefined;
  /** The tool's process id, when the tool gives it. */
  pid?: (env: NodeJS.ProcessEnv) => string | undefined;
  /** The tool's program name, for finding it among a process's parents. */
  program: RegExp;
}[] = [
  {
    tool: 'claude',
    test: (env) => env.CLAUDECODE !== undefined || env.CLAUDE_CODE_SESSION_ID !== undefined,
    id: (env) => env.CLAUDE_CODE_SESSION_ID,
    pid: (env) => env.CLAUDE_PID,
    program: /^claude$/i,
  },
  {
    tool: 'codex',
    test: (env) =>
      env.CODEX_THREAD_ID !== undefined ||
      env.CODEX_SANDBOX !== undefined ||
      env.CODEX_CI !== undefined,
    id: (env) => env.CODEX_THREAD_ID,
    program: /^codex$/i,
  },
  { tool: 'gemini', test: (env) => env.GEMINI_CLI !== undefined, program: /^gemini$/i },
  { tool: 'opencode', test: (env) => env.OPENCODE !== undefined, program: /^opencode$/i },
  { tool: 'cursor', test: (env) => env.CURSOR_AGENT !== undefined, program: /^cursor-agent$/i },
];

/**
 * The terminal the call's shell runs in, in a terminal manager (P42 point 4): Herdr puts it in
 * `HC_TERMINAL_ID` of every program it starts; none outside one.
 */
export function terminalOf(env: NodeJS.ProcessEnv): string | null {
  const id = (env.HC_TERMINAL_ID ?? '').trim();
  return id === '' ? null : id;
}

/** The program names the tools run as, for the walk up the parents. */
export function agentProgram(tool: string): RegExp {
  return TOOLS.find((one) => one.tool === tool)?.program ?? /^$/;
}

const pidOf = (text: string | undefined): number | null => {
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

/**
 * The session a call comes from, from the environment alone: the tool's variables name its kind,
 * its id and often its process; the generic `AI_AGENT` names the tool of one not listed. With no
 * process named, the calling shell's parent (`ppid`) stands in; `pid` stays empty when the tool
 * gives an id but no process (the caller may look for it once, when the session is first seen).
 */
export function foundSession(env: NodeJS.ProcessEnv, ppid: number): FoundSession {
  for (const known of TOOLS) {
    if (!known.test(env)) continue;
    const named = pidOf(known.pid?.(env));
    const id = known.id?.(env);
    if (named !== null) return { tool: known.tool, key: `${known.tool}:${named}`, pid: named };
    if (id) return { tool: known.tool, key: `${known.tool}:${id}`, pid: null };
    return { tool: known.tool, key: `${known.tool}:${ppid}`, pid: ppid };
  }
  const generic = /^[a-z][a-z0-9-]*/i.exec(env.AI_AGENT ?? '')?.[0]?.toLowerCase();
  const tool = generic ?? 'shell';
  return { tool, key: `${tool}:${ppid}`, pid: ppid };
}

/** True while process `pid` runs (a probe, no process is started); unknown counts as alive. */
export function pidAlive(pid: number | null): boolean {
  if (pid === null) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // No permission to signal it still means it exists.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True when `inner` is the folder `outer` or inside it (case-blind on Windows). */
export function folderWithin(inner: string, outer: string): boolean {
  const key = (folder: string): string => {
    const resolved = path.resolve(folder);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(key(outer), key(inner));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** True when two folders are the same one (case-blind on Windows). */
export function sameFolder(a: string, b: string): boolean {
  const key = (folder: string): string => {
    const resolved = path.resolve(folder);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return key(a) === key(b);
}

/** A session is alive when it isn't ended and its process runs. */
export function sessionAlive(session: Pick<SessionRow, 'endedAt' | 'pid'>): boolean {
  return session.endedAt === null && pidAlive(session.pid);
}

/**
 * A session counts as open (P48 point 6): not ended, not left antctl and its process alive. Every
 * place that asks whether a session is open (routing, delivery, the banner, the acting session,
 * `wait`, `here`, the tree, the terminal manager's status) asks this.
 */
export function sessionOpen(session: Pick<SessionRow, 'endedAt' | 'pid' | 'leftAt'>): boolean {
  return session.leftAt === null && sessionAlive(session);
}

export interface Noted {
  /** The calling session. */
  session: SessionRow;
}

export interface NoteDeps {
  env: NodeJS.ProcessEnv;
  ppid?: number;
  /** Looks for the tool's process among this one's parents; only when a new session has none. */
  findPid?: (tool: string) => Promise<number | null>;
  /** The time now, in ms. */
  now?: number;
}

/** A session's last activity is written again only when it is this old, in ms (P46 point 1). */
export const ACTIVE_EVERY_MS = 20_000;

/**
 * Records that `session` called antctl now (P46 point 1), when its last record is older than
 * `ACTIVE_EVERY_MS`: a call costs no write more often than that.
 */
export async function touchActive(
  ledger: Ledger,
  session: SessionRow,
  now: number = Date.now(),
): Promise<SessionRow> {
  if (now - Date.parse(session.lastActiveAt) < ACTIVE_EVERY_MS) return session;
  await ledger.touchSession(session.id);
  return (await ledger.session(session.id)) ?? session;
}

/**
 * Records the session behind a call from outside every run in `folder` (P46 point 1): every one is
 * a session of its own, found again by its key wherever it calls from, and it notes when it last
 * called. Sessions of the folder whose process is gone are ended (`closed`) as they are met. Writes
 * only when something changed.
 */
export async function noteSession(ledger: Ledger, folder: string, deps: NoteDeps): Promise<Noted> {
  const found = foundSession(deps.env, deps.ppid ?? process.ppid);
  const live = await ledger.sessions({ live: true });
  for (const one of live) {
    if (sameFolder(one.folder, folder) && !sessionAlive(one)) {
      await ledger.endSession(one.id, 'closed');
    }
  }
  let session = live.find((one) => one.key === found.key && sessionAlive(one));
  if (!session) {
    const pid = found.pid ?? (await deps.findPid?.(found.tool)) ?? deps.ppid ?? process.ppid;
    session = await ledger.startSession({
      key: found.key,
      folder: path.resolve(folder),
      tool: found.tool,
      pid,
      terminal: terminalOf(deps.env),
    });
  } else if (session.leftAt !== null) {
    // A left session stays left and isn't counted as active (P48 point 6): nothing is written.
    return { session };
  } else session = await touchActive(ledger, session, deps.now);
  // A session recorded before it had a terminal (or opened from another one) gets it now (P42 point 4).
  const terminal = terminalOf(deps.env);
  if (terminal !== null && session.terminal !== terminal && session.tool !== 'shell') {
    await ledger.setSessionTerminal(session.id, terminal);
    session = (await ledger.session(session.id))!;
  }
  return { session };
}
