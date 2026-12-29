// `antctl helpers [--space <folder>] [--all] [--json]` (R04 root cause 2): what the agent sessions in
// a folder started on their own (Claude Code's built-in Agent tool, a subagent), read from the
// tools' transcripts: each helper's description, model, whether it runs,
// is done or stopped, when, and the first of what it said at the end. By default the helpers of
// the folder you're in; `--space` names another folder and `--all` takes every folder a session ran
// antctl in. Recent ones only: those running now and those since the start of today. It only reads.
import { UsageError } from '../errors.js';
import { findHelpers } from '../helpers/find.js';
import { modelWord } from '../helpers/transcripts.js';
import { COMMAND } from '../name.js';
import { adapterParts } from '../tool-history/history.js';
import { spaceOf } from '../desk/space.js';
import type { CommandSpec, Context } from './context.js';
import { guardedLoader } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { withHost } from './host.js';

interface HelpersOptions {
  space?: string;
  all?: boolean;
}

/** The start of today, local time, in ms. */
export function startOfToday(now: number): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

async function run(ctx: Context, options: HelpersOptions): Promise<void> {
  if (options.all && options.space !== undefined)
    throw new UsageError('give --space or --all, not both');
  const now = Date.now();
  const since = startOfToday(now);
  const found = await withReadLedger(ctx, async (ledger) => {
    // Every folder looked at: the one asked for, or each one a session ran antctl in.
    const folders = options.all
      ? new Set((await ledger.sessions()).map((one) => spaceOf(one.folder)))
      : new Set([spaceOf(options.space ?? ctx.io.cwd)]);
    if (folders.size === 0) return [];
    const parts = new Map((await adapterParts(guardedLoader(ctx, ledger))).map(([n, p]) => [n, p]));
    return withHost(ctx, (host) => findHelpers([...folders], parts, host, ctx.io.env, now, since));
  });
  const helpers = found.map(({ tool: _tool, ...one }) => one);
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(helpers, null, 2)}\n`);
    return;
  }
  if (helpers.length === 0) {
    const where = options.all ? 'any folder' : 'the folder';
    ctx.io.stdout(`no helpers of any session in ${where} running or finished today\n`);
    return;
  }
  for (const one of helpers) {
    const model = one.model ? `, ${modelWord(one.model)}` : '';
    ctx.io.stdout(`${one.state.padEnd(7)}  [${one.sessionLabel}] ${one.what}${model}\n`);
    // The whole result, so a session asked "what did the helper find?" can read it here.
    const whole = one.fullResult || one.result;
    if (whole) {
      for (const line of whole.split(/\r?\n/)) ctx.io.stdout(`         ${line}\n`);
    }
  }
}

export const helpersCommand: CommandSpec = {
  name: 'helpers',
  summary:
    'list the helpers (subagents) of every agent session in the folder, running now or today',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure: (command) =>
    command
      .option('--space <folder>', "the folder whose sessions' helpers to list (default: this one)")
      .option('--all', `the sessions of every folder a session ran ${COMMAND} in`),
  async run(ctx, _args, options) {
    await run(ctx, options as HelpersOptions);
  },
};
