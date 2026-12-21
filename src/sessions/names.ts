// A session's name (P46 point 4, decision 12): its terminal's title in the terminal manager (what
// the agent tool sets, e.g. `Antctl flows overview`), read by the daemon on its cycle and written
// to the ledger only when it changed; the UI never asks the terminal manager itself. A title is
// stripped of control characters and the status marks agent tools put before it, and cut to a short
// length. A session with no name reads `<tool> session HH:MM` (with the date when it is not
// today's), as its start time.
import type { Ledger, SessionRow } from '../ledger/ledger.js';
import type { HerdrClient } from '../runtime/herdr/client.js';
import { sessionAlive } from './outside.js';
import { COMMAND } from '../name.js';

/** The label an open session's terminal carries for the sidebar (P47). */
export const SESSION_LABEL = `${COMMAND}.session`;
/** The folder antctl counts the session in, so the sidebar lists the sessions the UI counts (P47). */
export const SESSION_FOLDER_LABEL = `${COMMAND}.folder`;

/** Removes the two labels from a terminal, so the sidebar no longer lists it as an open session (P48 point 8). */
export async function clearSessionLabels(
  client: Pick<HerdrClient, 'label'>,
  terminal: string,
): Promise<void> {
  await client.label(terminal, { [SESSION_LABEL]: '', [SESSION_FOLDER_LABEL]: '' });
}

/** The longest name kept, in characters. */
export const NAME_MAX = 40;

/**
 * A terminal title as a session name: control characters and escapes dropped, the status mark an
 * agent tool puts before its title (a glyph or spinner) removed, spaces folded, cut at `NAME_MAX`
 * with an ellipsis. Undefined when nothing readable is left, or the title is only a path or the
 * program's own name.
 */
export function cleanTitle(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|.)?/g, '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/^[^\p{L}\p{N}(["']+/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '' || /^([a-z]:)?[\\/~]/i.test(text)) return undefined;
  const chars = [...text];
  return chars.length > NAME_MAX
    ? `${chars
        .slice(0, NAME_MAX - 1)
        .join('')
        .trimEnd()}…`
    : text;
}

/** An agent tool's short name: `claude-code` is `claude`. */
function toolName(tool: string): string {
  return tool.replace(/-code$/, '').replace(/-cli$/, '');
}

const two = (n: number): string => String(n).padStart(2, '0');

/** `claude session 14:05`, or `claude session 20 Dec 14:05` when it began on another day. */
export function fallbackName(
  session: Pick<SessionRow, 'tool' | 'startedAt'>,
  now: Date = new Date(),
): string {
  const at = new Date(session.startedAt);
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  const today =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  const day = today
    ? ''
    : `${at.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][at.getMonth()]} `;
  return `${toolName(session.tool)} session ${day}${time}`;
}

/** What a session reads as: its name, else the fallback. */
export function sessionName(
  session: Pick<SessionRow, 'name' | 'tool' | 'startedAt'>,
  now?: Date,
): string {
  return session.name ?? fallbackName(session, now);
}

/**
 * Reads the title of each open session's terminal and records the ones that changed (P46
 * point 4). Only sessions with a recorded terminal are asked, and a terminal the manager no longer
 * knows keeps the name it had. A session that left antctl has its two labels removed, once
 * (`cleared` remembers which; P48 point 8). Returns how many names were written.
 */
export async function refreshNames(
  ledger: Ledger,
  client: Pick<HerdrClient, 'get' | 'label'>,
  cleared: Set<string> = new Set(),
): Promise<number> {
  let written = 0;
  const all = await ledger.sessions({ live: true });
  // A terminal can hold a row per project (P50 point 1): the one last active keeps its labels.
  const labelled = new Map<string, SessionRow>();
  for (const one of all) {
    if (one.terminal === null || one.leftAt !== null || !sessionAlive(one)) continue;
    const held = labelled.get(one.terminal);
    if (!held || one.lastActiveAt > held.lastActiveAt) labelled.set(one.terminal, one);
  }
  for (const session of all) {
    if (session.terminal === null || session.tool === 'shell' || !sessionAlive(session)) continue;
    if (session.leftAt !== null) {
      if (labelled.has(session.terminal)) continue;
      const once = `${session.id}@${session.leftAt}`;
      if (cleared.has(once)) continue;
      cleared.add(once);
      try {
        const terminal = await client.get(session.terminal);
        if (
          terminal.labels[SESSION_LABEL] !== undefined ||
          terminal.labels[SESSION_FOLDER_LABEL] !== undefined
        ) {
          await clearSessionLabels(client, session.terminal);
        }
      } catch {
        // A terminal the manager no longer knows has no labels to clear.
      }
      continue;
    }
    let title: string | undefined;
    try {
      const terminal = await client.get(session.terminal);
      title = cleanTitle(terminal.title);
      // The label the terminal manager's sidebar finds the session's own terminal by (P47).
      if (
        labelled.get(session.terminal)?.id === session.id &&
        (terminal.labels[SESSION_LABEL] !== session.id ||
          terminal.labels[SESSION_FOLDER_LABEL] !== session.folder)
      ) {
        await client.label(session.terminal, {
          [SESSION_LABEL]: session.id,
          [SESSION_FOLDER_LABEL]: session.folder,
        });
      }
    } catch {
      continue;
    }
    if (title === undefined || title === session.name) continue;
    await ledger.setSessionName(session.id, title);
    written += 1;
  }
  return written;
}
