// Limit changes the owner gave through an agent tool's session (P44 point 1): the rows carry
// `through: { session, tool }`; `status` and `here` show the recent ones, one short line each.
import type { Ledger } from '../ledger/ledger.js';
import { LIMIT_EVENTS } from '../ledger/ledger.js';
import { agoText } from '../ui/ago.js';
import { limitText } from './keys.js';

export interface ThroughChange {
  at: string;
  /** `set` or `remove`. */
  did: 'set' | 'remove';
  target: string;
  key: string;
  value: string | null;
  session: string;
  tool: string;
}

/** How many recent changes are shown, and how far back. */
const SHOWN = 3;
const DAYS = 7;

/** The latest limit changes given through a session, newest first. */
export async function limitsThroughSessions(
  ledger: Ledger,
  now: string = new Date().toISOString(),
): Promise<ThroughChange[]> {
  const since = new Date(Date.parse(now) - DAYS * 86_400_000).toISOString();
  const out: ThroughChange[] = [];
  for (const type of [LIMIT_EVENTS.set, LIMIT_EVENTS.removed]) {
    for (const row of await ledger.history({ type, since })) {
      const body = row.body as Record<string, unknown> | null;
      const through = body?.through as { session?: unknown; tool?: unknown } | undefined;
      if (typeof through?.session !== 'string' || typeof through.tool !== 'string') continue;
      const key = String(body?.key);
      out.push({
        at: row.at,
        did: type === LIMIT_EVENTS.set ? 'set' : 'remove',
        target: String(body?.target),
        key,
        value:
          type === LIMIT_EVENTS.set && body?.value !== undefined ? safeText(key, body.value) : null,
        session: through.session,
        tool: through.tool,
      });
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, SHOWN);
}

function safeText(key: string, value: unknown): string {
  try {
    return limitText(key, value as Parameters<typeof limitText>[1]);
  } catch {
    return String(value);
  }
}

/** One line each: `limit set max_parallel = 2 on person:x, through a claude session (2h ago)`. */
export function throughLines(changes: readonly ThroughChange[], now: string): string[] {
  return changes.map((one) => {
    const what =
      one.did === 'set'
        ? `set ${one.key} = ${one.value} on ${one.target}`
        : `removed ${one.key} on ${one.target}`;
    return `limit ${what}, given through a ${one.tool} session (${agoText(one.at, now)})`;
  });
}
