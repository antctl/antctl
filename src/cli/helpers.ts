// `antctl helpers [--space <folder>] [--all] [--json]` (R04 root cause 2): what the main session's own
// agent tool started on its own (Claude Code's built-in Agent tool, a subagent), read from the
// tool's transcripts of the main session: each helper's description, model, whether it runs,
// is done or stopped, when, and the first of what it said at the end. By default the helpers of
// the folder you're in; `--space` names another folder and `--all` every folder's. Recent ones
// only: those running now and those since the start of today. It only reads.
import { UsageError } from '../errors.js';
import { findHelpers, type ChatSession } from '../helpers/find.js';
import { modelWord } from '../helpers/transcripts.js';
import { readLanes } from '../lanes/lanes-file.js';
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
  const space = options.all ? undefined : spaceOf(options.space ?? ctx.io.cwd);
  const { file } = await readLanes(ctx.home.dir);
  const found = await withReadLedger(ctx, async (ledger) => {
    const chats: ChatSession[] = [];
    for (const one of await ledger.deskRuns(undefined, space)) {
      const tool = file.lanes[one.lane]?.tool;
      if (one.ask || !one.session || !one.space || !tool) continue;
      // Running now, or touched since the start of today.
      if (one.state !== 'running' && Date.parse(one.endedAt ?? one.startedAt) < since) continue;
      chats.push({ tool, space: one.space, session: one.session });
    }
    // Every folder looked at: the one asked for, or each one antctl knows.
    const spaces = space !== undefined ? [space] : (await ledger.spaces()).map((one) => one.space);
    if (spaces.length === 0 && chats.length === 0) return [];
    const parts = new Map((await adapterParts(guardedLoader(ctx, ledger))).map(([n, p]) => [n, p]));
    return withHost(ctx, (host) => findHelpers(chats, spaces, parts, host, ctx.io.env, now, since));
  });
  const helpers = found.map(({ tool: _tool, ...one }) => one);
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(helpers, null, 2)}\n`);
    return;
  }
  if (helpers.length === 0) {
    ctx.io.stdout('no helpers of any session in the folder running or finished today\n');
    return;
  }
  for (const one of helpers) {
    const model = one.model ? `, ${modelWord(one.model)}` : '';
    ctx.io.stdout(`${one.state.padEnd(7)}  [${one.sessionLabel}] ${one.what}${model}\n`);
    // The whole result, so a main session asked "what did the helper find?" can read it here.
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
  configure: (command) =>
    command
      .option(
        '--space <folder>',
        "the folder whose main session's helpers to list (default: this one)",
      )
      .option('--all', "every folder's main sessions"),
  async run(ctx, _args, options) {
    await run(ctx, options as HelpersOptions);
  },
};
