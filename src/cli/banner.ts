// The banner (P42 point 4, P46 point 3): any command a session runs, from outside every run, prints
// first on stderr what waits for the owner that went to this session and it wasn't told yet (a
// question, a step for you, a held run), so the agent that reads the command sees it while stdout
// stays clean. Only the questions routed to the calling session show; any open session of the
// project may still `answer` one. The same call notes that the session was active (P46 point 1).
// It is shown through pipes too, since an agent tool reads a command's output through them. Each
// item shows once per session: that the session saw it is recorded (`session.told`, as `seen`),
// which doesn't count as told in the terminal's sense (the owner may still not know). Not with
// `--json`, not for the commands that list questions anyway, and off with `deliver_questions =
// false`. Costs one ledger open for a session of an agent tool and nothing for any other caller.
// A session with no terminal manager can't be typed into, so there the banner also reminds of what it
// showed and still waits, at most once every `remind_minutes` (P65, `sessions/remind.ts`).
// A tap told to the session (a helper it started looks odd, `sessions/taps.ts`) shows first, under
// its own words, also for the commands that list questions, once per tap and session and not one
// `wait` already gave it. Being shown one is no reaction: nothing is recorded as seen or let be.
import os from 'node:os';
import { useColony } from '../adapters/facts.js';
import { resolveHome } from '../home/home.js';
import { RUN_TOKEN_ENV } from '../name.js';
import { envValue } from '../proc/env.js';
import { foundSession, sessionAlive, sessionAt, touchActive } from '../sessions/outside.js';
import type { Settings } from '../settings/settings.js';
import type { Context } from './context.js';

/** The commands that list the questions themselves, and the ledger's own upkeep, so they print no banner. */
const OWN_LIST = new Set(['here', 'inbox', 'status', 'wait', 'ui', 'ledger', 'leave', 'join']);
/** The commands that print no taps: `wait` gives them itself. */
const NO_TAPS = new Set(['wait', 'ui', 'ledger', 'leave', 'join']);

/**
 * The banner after a read the daemon answered (P25): the daemon can't know which session calls, so
 * it only says that something waits, and the caller prints its own banner. Never throws.
 */
export async function bannerAfterRead(argv: readonly string[]): Promise<void> {
  try {
    if (argv.includes('--json') || envValue(process.env, RUN_TOKEN_ENV)) return;
    if (foundSession(process.env, process.ppid).tool === 'shell') return;
    const { commandOf } = await import('../sync/offer.js');
    const { name, colony } = commandOf(argv);
    if (name === undefined || OWN_LIST.has(name)) return;
    const [env, cwd, homedir] = [process.env, process.cwd(), os.homedir()];
    const home = resolveHome({ flag: colony, env, cwd, homedir });
    useColony(home.dir);
    const { resolveCaller } = await import('./caller.js');
    let settings: Promise<Settings> | undefined;
    await printBanner(
      {
        io: {
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
          ...{ env, cwd, homedir },
        },
        home,
        ...{ safe: false, json: false, debug: false },
        caller: () => resolveCaller(env),
        settings: () =>
          (settings ??= import('../settings/settings.js').then(
            async ({ loadSettings }) => (await loadSettings(home.dir)).settings,
          )),
      },
      name,
    );
  } catch {
    // No banner then.
  }
}

/** Prints the banner for a call of `command` (its top-level name) when it is due. Never throws. */
export async function printBanner(ctx: Context, command: string): Promise<void> {
  try {
    if (ctx.ledger || command === 'ledger') return;
    if (envValue(ctx.io.env, RUN_TOKEN_ENV)) return;
    const found = foundSession(ctx.io.env, process.ppid);
    if (found.tool === 'shell') return;
    const { deliverQuestions, remindMs } = await ctx.settings();
    const due = !ctx.json && !NO_TAPS.has(command) && deliverQuestions;
    const questions = due && !OWN_LIST.has(command);
    const { withLedger } = await import('./open.js');
    const text = await withLedger(
      ctx,
      async (ledger) => {
        const caller = ledger.verifiedCaller;
        if (caller.kind !== 'local' || caller.desk !== undefined) return undefined;
        const live = await ledger.sessions({ live: true });
        // The row of the project the call is in, else the session's last active one (P50 point 1).
        const known =
          (await sessionAt(ledger, live, found.key, ctx.io.cwd)) ??
          live
            .filter((one) => one.key === found.key && sessionAlive(one))
            .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
            .at(0);
        // A left session is told nothing and isn't counted as active (P48 point 6).
        if (!known || known.leftAt !== null) return undefined;
        // Every call of a recorded session notes when it was last active (P46 point 1).
        const session = await touchActive(ledger, known);
        if (!due) return undefined;
        const { tapBanner, tapsFor, untoldTaps } = await import('../sessions/taps.js');
        const taps = await untoldTaps(
          ledger,
          session.id,
          await tapsFor(ledger, `session:${session.id}`),
        );
        let out = '';
        if (taps.length > 0) {
          const width = process.stderr.isTTY ? process.stderr.columns : undefined;
          out = await tapBanner(ctx.home.dir, taps, width);
          await ledger.recordTold(
            session.id,
            taps.map((tap) => tap.id),
            'seen',
          );
        }
        if (!questions) return out;
        const { bannerText, waitingItems } = await import('../sessions/deliver.js');
        const waiting = await waitingItems(ledger, { session: session.id, pin: true });
        if (waiting.length === 0) return out;
        const ids = waiting.map((one) => one.item.id);
        const [told, seen] = await Promise.all([
          ledger.toldRows(ids, 'delivered', session.id),
          ledger.toldRows(ids, 'seen', session.id),
        ]);
        const fresh = waiting
          .map((one) => one.item)
          .filter((item) => !told.has(item.id) && !seen.has(item.id));
        const { dueReminders, lastSaid, noteSaid, reminderBanner } =
          await import('../sessions/remind.js');
        const said = await lastSaid(ledger, session.id);
        const again =
          session.terminal !== null
            ? []
            : dueReminders(
                waiting.flatMap(({ item }) => {
                  const at = seen.get(item.id);
                  return at === undefined ? [] : [{ item, at }];
                }),
                said,
                { everyMs: remindMs, withNew: fresh.length > 0 },
              );
        if (fresh.length + again.length === 0) return out;
        await ledger.recordTold(
          session.id,
          fresh.map((item) => item.id),
          'seen',
        );
        if (session.terminal === null) {
          const named = [...fresh, ...again].map((item) => item.id);
          await noteSaid(ledger, session.id, said, { waiting: ids, named });
        }
        if (fresh.length > 0) out += bannerText(fresh);
        return again.length > 0 ? out + reminderBanner(again) : out;
      },
      { snapshot: false, quietAttribution: true },
    );
    if (text) ctx.io.stderr(text);
  } catch {
    // A banner that can't be made never fails the command.
  }
}
