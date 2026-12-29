// Starting the background helper for work that can go on (P42 point 6): `flow start`, `answer` and
// `flow answer` leave work for the daemon (a queued step, a run that goes on), so they start it
// when none runs, as `assign` does (P19 point 13): through the io's hook, which tests leave unset,
// unless it's turned off. The note goes to stderr, so `--json` output stays one object.
import { daemonStartedLine } from '../daemon/idle.js';
import { COMMAND, NO_AUTO_DAEMON_ENV } from '../name.js';
import type { Context } from './context.js';

/** The command that starts the helper by hand. */
const START = `${COMMAND} daemon --detach`;

/**
 * Starts the background helper when `work` waits for it and it isn't running (`running`), and says
 * so on stderr; when it can't, says how to start it. Never throws.
 */
export async function startHelperFor(
  ctx: Context,
  state: { running: boolean; work: boolean },
): Promise<void> {
  if (state.running || !state.work) return;
  if (!ctx.io.startDaemon || ctx.io.env[NO_AUTO_DAEMON_ENV]) return;
  try {
    await ctx.io.startDaemon(ctx);
    ctx.io.stderr(`note: ${daemonStartedLine((await ctx.settings()).daemon.idleStopMinutes)}\n`);
  } catch (error) {
    ctx.io.stderr(
      `note: couldn't start the background helper: ${error instanceof Error ? error.message : String(error)}; start it with \`${START}\`\n`,
    );
  }
}
