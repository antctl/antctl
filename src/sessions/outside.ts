// The outside session behind a call (P38 point 1, FR-09, FR-11): the agent session you work in
// that runs antctl from outside every run. Every one is a session of its own (P46 point 1), with the
// time it last called antctl; what it starts hangs under it. A session is found
// from what its tool puts in the environment (a few variables, no process table read, so a call
// stays as fast as before), and its process is the one the tool names, else the calling shell's
// parent. A session is alive while its process is.
import path from 'node:path';
import { shippedFacts, toolFacts, type ToolFacts } from '../adapters/facts.js';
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

/** An agent tool as its sessions are told apart. */
interface KnownTool {
  /** The name its sessions go by. */
  tool: string;
  /** Any of these set marks a shell it started. */
  env: readonly string[];
  /** The variable with the session's own id, when the tool gives one. */
  id?: string;
  /** The variable with the tool's process id, when the tool gives it. */
  pid?: string;
  /** The tool's program names, for finding it among a process's parents. */
  program?: readonly string[];
}

/** Tools people run antctl from that have no adapter, so nothing else says how to know them. */
const NO_ADAPTER: readonly KnownTool[] = [
  { tool: 'gemini', env: ['GEMINI_CLI'], program: ['gemini'] },
  { tool: 'cursor', env: ['CURSOR_AGENT'], program: ['cursor-agent'] },
];

/**
 * The order the tools are asked in; any other comes after. One tool runs inside another's shell
 * with both their variables set, so the order stays the same whatever adapters are added.
 */
const ORDER = ['claude', 'codex', 'gemini', 'opencode', 'cursor'];

const built = new WeakMap<readonly ToolFacts[], readonly KnownTool[]>();

/** The tools known by their sessions, built once for each list of adapters. */
function knownTools(): readonly KnownTool[] {
  const facts = toolFacts();
  let known = built.get(facts);
  if (!known) {
    const shipped = new Set(shippedFacts().map((one) => one.tool));
    const byName = new Map(NO_ADAPTER.map((one) => [one.tool, one]));
    // The shipped adapters last, so another can't take the place of one of their names.
    for (const one of [...facts].sort(
      (a, b) => Number(shipped.has(a.tool)) - Number(shipped.has(b.tool)),
    )) {
      if (!one.session) continue;
      const { name, ...says } = one.session;
      byName.set(name, { tool: name, ...says });
    }
    const place = (one: KnownTool): number => {
      const at = ORDER.indexOf(one.tool);
      return at < 0 ? ORDER.length : at;
    };
    known = [...byName.values()].sort((a, b) => place(a) - place(b));
    built.set(facts, known);
  }
  return known;
}

/**
 * The terminal the call's shell runs in, in a terminal manager (P42 point 4): Herdr puts it in
 * `HC_TERMINAL_ID` of every program it starts; none outside one.
 */
export function terminalOf(env: NodeJS.ProcessEnv): string | null {
  const id = (env.HC_TERMINAL_ID ?? '').trim();
  return id === '' ? null : id;
}

/** The program names of every tool known by its sessions, also of those with no adapter. */
export function sessionPrograms(): string[] {
  return knownTools().flatMap((one) => one.program ?? []);
}

/**
 * The tools' processes that `env` names. A variable alone may only be inherited, e.g. by a terminal
 * that a session opened; its process counts only when it is among the caller's parents.
 */
export function sessionPids(env: NodeJS.ProcessEnv): { tool: string; pid: number }[] {
  return knownTools().flatMap((one) => {
    const pid = pidOf(one.pid === undefined ? undefined : env[one.pid]);
    return pid === null ? [] : [{ tool: one.tool, pid }];
  });
}

/** The program names the tools run as, for the walk up the parents. */
export function agentProgram(tool: string): RegExp {
  const names = knownTools().find((one) => one.tool === tool)?.program;
  if (!names) return /^$/;
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^(?:${escaped.join('|')})$`, 'i');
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
  for (const known of knownTools()) {
    if (!known.env.some((name) => env[name] !== undefined)) continue;
    const named = pidOf(known.pid === undefined ? undefined : env[known.pid]);
    const id = known.id === undefined ? undefined : env[known.id];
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

/** The folders a project covers around `folder`: the roots of the projects holding it, else the folder itself. */
export async function scopeOf(ledger: Ledger, folder: string): Promise<string[]> {
  const roots = (await ledger.projects())
    .map((one) => one.path)
    .filter((one): one is string => one !== null && folderWithin(folder, one));
  return roots.length > 0 ? roots : [path.resolve(folder)];
}

/** Whether `folder` is in the project the roots `scope` describe (the exact folder when it is no project's). */
export function inScope(scope: readonly string[], folder: string): boolean {
  return scope.some((root) => folderWithin(folder, root) || sameFolder(folder, root));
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
 * The place of a call from a folder (P50 point 1): the deepest project holding it (its path), else
 * the folder itself.
 */
export async function placeOf(ledger: Ledger, folder: string): Promise<string> {
  const scope = await scopeOf(ledger, folder);
  return scope.reduce((deepest, root) => (root.length > deepest.length ? root : deepest));
}

/**
 * The row of session `key` that holds the place of a call from `folder` (P50 point 1): a session
 * has a row per project, and a call from inside a row's scope belongs to it. The last active one
 * when several hold the place; undefined when the session has no row there. `ok` picks which rows
 * count (alive, open).
 */
export async function sessionAt(
  ledger: Ledger,
  sessions: readonly SessionRow[],
  key: string,
  folder: string,
  ok: (session: SessionRow) => boolean = sessionAlive,
): Promise<SessionRow | undefined> {
  const here: SessionRow[] = [];
  for (const one of sessions) {
    if (one.key !== key || !ok(one)) continue;
    if (inScope(await scopeOf(ledger, one.folder), folder)) here.push(one);
  }
  return here.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)).at(0);
}

/**
 * Records the session behind a call from outside every run in `folder` (P46 point 1): every one is
 * a session of its own, found again by its key and its place (the project the call is in, P50
 * point 1), and it notes when it last called. A call from a project the session has no row in
 * starts one there, with the same key, name and terminal. Sessions of the folder whose process is
 * gone are ended (`closed`) as they are met. Writes only when something changed.
 */
export async function noteSession(ledger: Ledger, folder: string, deps: NoteDeps): Promise<Noted> {
  const found = foundSession(deps.env, deps.ppid ?? process.ppid);
  const live = await ledger.sessions({ live: true });
  for (const one of live) {
    if (sameFolder(one.folder, folder) && !sessionAlive(one)) {
      await ledger.endSession(one.id, 'closed');
    }
  }
  let session = await sessionAt(ledger, live, found.key, folder);
  if (!session) {
    // The session's other rows (another project's) lend their pid, name and terminal.
    const sibling = live.find((one) => one.key === found.key && sessionAlive(one));
    const pid =
      found.pid ?? sibling?.pid ?? (await deps.findPid?.(found.tool)) ?? deps.ppid ?? process.ppid;
    session = await ledger.startSession({
      key: found.key,
      folder: await placeOf(ledger, folder),
      tool: found.tool,
      pid,
      terminal: terminalOf(deps.env) ?? sibling?.terminal ?? null,
    });
    if (sibling?.name) {
      await ledger.setSessionName(session.id, sibling.name);
      session = (await ledger.session(session.id))!;
    }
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
