// `antctl sync ["hint"] [--since <when>] [--yes]` (FR-14.13–FR-14.15, FR-15.24; ADR-0034): sets the
// current folder (its space) up from its history, or syncs it with what's new since its last sync.
// It lists what's new in each source, shows the estimate, asks `Start? Y/n` in your terminal unless
// `--yes`, and then fires the analyzer (copied from the examples on first use, as `antctl analyze`
// does) with the sources, the hint, the folder and the colony's persons, processes and projects in
// its brief, and a `sync.requested` row with them (never their text). With nothing new it fires
// nothing. The daemon is started when it's off, since the analyzer hands the sessions to bare tasks.
// - `--list` prints what a sync would read and its estimate, and starts nothing.
// - `--show <source> [<session>|memory]` prints one source's text with secrets removed, each line
//   marked so the run's logs keep "session text not kept" instead (ADR-0034 points 5 and 6); a run
//   on a lane of another vendor than the session's is refused.
// - `--setup-question` and `--setup-answer yes|no` are the first-run question asked once per folder (FR-15.24, ADR-0034 point 8): the question with the estimate
//   (or nothing when it isn't asked), and the answer recorded as `folder.setup_asked`; yes syncs.
import path from 'node:path';
import { personPlaces } from '../agents/person-projects.js';
import { daemonIsUp } from '../desk/since.js';
import { spaceOf } from '../desk/space.js';
import { fireNow } from '../daemon/fire.js';
import { RefusedError, UsageError } from '../errors.js';
import type { ModHost } from '../host/client.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { SESSION_TEXT_MARK } from '../runs/logs.js';
import type { Settings } from '../settings/settings.js';
import {
  SYNC_EVENTS,
  briefLines,
  syncLanes,
  estimate,
  planBody,
  planLines,
  settleCursors,
  setupAnswer,
  setupQuestionText,
  showText,
  syncPlan,
  type SyncDeps,
  type SyncPlan,
} from '../sync/sources.js';
import { parseSince } from '../tool-history/window.js';
import { copyAnalyzer, currentCopy, openTask } from './analyze.js';
import { actorOf, coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { detach } from './daemon.js';
import { withHost } from './host.js';
import { shortId } from './ids.js';
import { guardedLoader, withLedger } from './open.js';

interface SyncOptions {
  since?: string;
  yes?: boolean;
  list?: boolean;
  show?: string;
  folder?: string;
  setupQuestion?: boolean;
  setupAnswer?: string;
}

/** How long `Start? Y/n` waits for you. */
const ASK_MS = 10 * 60_000;

/** The folder a call is about: `--folder`, else the one it's run in. */
export function syncFolder(ctx: Context, folder?: string): string {
  return spaceOf(folder === undefined ? ctx.io.cwd : path.resolve(ctx.io.cwd, folder));
}

/** Runs `fn` with what reading a folder's history needs, the ledger open as the caller. */
async function withSync<T>(
  ctx: Context,
  fn: (deps: SyncDeps, ledger: Ledger, host: ModHost, settings: Settings) => Promise<T>,
): Promise<T> {
  const settings = await ctx.settings();
  return withLedger(ctx, (ledger) =>
    withHost(
      ctx,
      (host) =>
        fn(
          {
            ledger: ledger.as(coreCaller()),
            loader: guardedLoader(ctx, ledger),
            host,
            env: ctx.io.env,
            home: ctx.home.dir,
            firstDays: settings.sync.firstDays,
            maxSessions: settings.sync.maxSessions,
            budgetTokens: settings.sync.budgetTokens,
            ...(settings.sync.lane !== undefined ? { lane: settings.sync.lane } : {}),
            perVendor: settings.sync.perVendor,
            hidden: ledger.hiddenValues(),
          },
          ledger,
          host,
          settings,
        ),
      settings,
    ),
  );
}

/** The analyzer's brief for this sync: the folder, the sources, the hint and what the colony has. */
async function briefText(
  core: Ledger,
  plan: SyncPlan,
  lanes: ReadonlyMap<string, string>,
  home: string,
): Promise<{ text: string; colony: Record<string, string[]> }> {
  const agents = (await core.agents()).filter((agent) => agent.retiredAt === null);
  // Each person with where it works (DESIGN A8 "A person per project").
  const persons: string[] = [];
  for (const agent of agents.filter((one) => one.kind === 'person')) {
    const places = await personPlaces(home, agent.name);
    persons.push(
      `${agent.name} (${places.everywhere ? 'every project' : `project ${places.projects.join(', ')}`})`,
    );
  }
  const colony = {
    persons,
    processes: agents.filter((agent) => agent.kind === 'process').map((agent) => agent.name),
    projects: (await core.projects()).map(
      (project) => `${project.name}${project.path ? ` (${project.path})` : ''}`,
    ),
  };
  const text = [
    `This firing is a sync of the folder ${plan.folder}: follow your flow's "A sync" part.`,
    plan.hint ? `The hint: "${plan.hint}".` : 'No hint was given.',
    `The colony has persons: ${colony.persons.join(', ') || 'none'}; processes: ${colony.processes.join(', ') || 'none'}; projects: ${colony.projects.join(', ') || 'none'}.`,
    'The sources, each session with the lane to summarise it on:',
    ...briefLines(plan, lanes),
  ].join('\n');
  return { text, colony };
}

/** Lists, estimates, asks, then fires the analyzer, starting the daemon when it is off. */
async function sync(ctx: Context, hint: string | undefined, options: SyncOptions): Promise<void> {
  const since = sinceOption(options.since);
  const folder = syncFolder(ctx, options.folder);
  const startDaemon = await withSync(ctx, async (deps, ledger, host, settings) => {
    const core = deps.ledger;
    await settleCursors(core, folder);
    const plan = await syncPlan(deps, { folder, since, hint });
    const lanes = await syncLanes(deps, folder, plan);
    const estimated = estimate(plan, lanes);
    if (ctx.json && options.list) {
      ctx.io.stdout(`${JSON.stringify({ ...planBody(plan), estimate: estimated }, null, 2)}\n`);
      return false;
    }
    ctx.io.stdout(
      planLines(plan)
        .map((line) => `${line}\n`)
        .join(''),
    );
    if (!plan.anything) {
      ctx.io.stdout('nothing new to read since the last sync; nothing started\n');
      return false;
    }
    ctx.io.stdout(`estimate: ${estimated.text}\n`);
    if (options.list) return false;
    if (lanes.size === 0) {
      throw new RefusedError("no lane is ready to read this folder's history on", {
        fix: `turn a tool on with \`${COMMAND} lane resume <tool>\`, or set \`[sync] lane\``,
      });
    }
    if (options.yes !== true) {
      if (!ctx.io.isTerminal || !ctx.io.readLine) {
        throw new UsageError('sync asks before it starts, and this is no terminal', {
          fix: 'add --yes to start without asking',
        });
      }
      ctx.io.stdout('Start? Y/n ');
      const said = (await ctx.io.readLine(ASK_MS))?.trim().toLowerCase();
      if (said === undefined || !['', 'y', 'yes'].includes(said)) {
        ctx.io.stdout('nothing started\n');
        return false;
      }
    }
    const name = (await currentCopy(core)) ?? (await copyAnalyzer(ctx, ledger));
    const open = await openTask(core, name);
    if (open) {
      throw new RefusedError(
        `the analyzer's task ${shortId(open.id)} is still ${open.state}; sync again once it ends`,
        { fix: `\`${COMMAND} task ${shortId(open.id)}\` shows what it waits for` },
      );
    }
    const brief = await briefText(core, plan, lanes, ctx.home.dir);
    const caller = ledger.verifiedCaller;
    const by = caller.kind === 'local' || caller.kind === 'owner' ? 'you' : actorOf(caller);
    const task = await fireNow(
      {
        ledger: core,
        home: deps.home,
        loader: deps.loader,
        host,
        settings,
        log: () => undefined,
      },
      name,
      by,
      { text: `\`${COMMAND} sync\` of ${folder}`, extra: brief.text, detail: { sync: folder } },
    );
    await core.append({
      type: SYNC_EVENTS.requested,
      body: { ...planBody(plan), task, analyzer: name, by, ...brief.colony },
    });
    ctx.io.stdout(
      `fired ${name}: task ${shortId(task)}; its proposals come to your inbox as one request\n`,
    );
    return !(await daemonIsUp(core));
  });
  if (startDaemon) {
    await detach(ctx);
    ctx.io.stdout('started the daemon, which runs it\n');
  }
}

function sinceOption(text: string | undefined): Date | undefined {
  if (text === undefined) return undefined;
  const since = parseSince(text);
  if (!since) {
    throw new UsageError(`--since "${text}" is neither a duration nor a date`, {
      fix: 'e.g. --since 14d, or --since 2026-11-01',
    });
  }
  return since;
}

/** `--show`: one source's text, secrets removed and each line marked; another vendor's run refused. */
async function show(
  ctx: Context,
  source: string,
  session: string | undefined,
  folder: string,
): Promise<void> {
  const text = await withSync(ctx, async (deps, ledger) => {
    const shown = await showText(deps, { folder, source, session });
    const caller = ledger.verifiedCaller;
    if (deps.perVendor && caller.kind === 'run' && shown.vendor !== undefined) {
      const run = await ledger.run(caller.run);
      const { file } = await readLanes(deps.home);
      const vendor = run ? file.lanes[run.lane]?.vendor : undefined;
      if (vendor !== shown.vendor) {
        const why = `this session was seen by ${shown.vendor}; a run on a lane of ${vendor ?? 'another vendor'} can't read it`;
        await ledger.recordCommandRefusal({ command: `sync --show ${source}`, why });
        throw new RefusedError(why, {
          fix: `give it to a bare task on a ${shown.vendor} lane (\`${COMMAND} assign --bare --lane <lane>\`)`,
        });
      }
    }
    return shown.text;
  });
  const lines = text === '' ? ['(nothing)'] : text.split(/\r?\n/);
  ctx.io.stdout(lines.map((line) => `${SESSION_TEXT_MARK} ${line}\n`).join(''));
}

/** The first-run question for a folder, or undefined when it isn't asked (ADR-0034 point 8). */
export async function setupQuestion(ctx: Context, folder: string): Promise<string | undefined> {
  return withSync(ctx, async (deps) => {
    const core = deps.ledger;
    if ((await setupAnswer(core, folder)) !== undefined) return undefined;
    const states = await core.laneStates();
    if (![...states.values()].some((one) => one.state === 'ready')) return undefined;
    await settleCursors(core, folder);
    const plan = await syncPlan(deps, { folder });
    if (!plan.anything) return undefined;
    return setupQuestionText(estimate(plan, await syncLanes(deps, folder, plan)));
  });
}

/** Records the first-run answer for `folder`; yes then syncs it with `--yes`. */
export async function answerSetup(ctx: Context, folder: string, answer: string): Promise<void> {
  const said = answer.trim().toLowerCase();
  const yes = ['', 'y', 'yes'].includes(said);
  if (!yes && !['n', 'no'].includes(said)) {
    throw new UsageError(`--setup-answer is yes or no, not "${answer}"`);
  }
  const already = await withLedger(ctx, async (ledger) => {
    ledger.onlyYou('sync --setup-answer');
    const asked = await setupAnswer(ledger, folder);
    if (asked !== undefined) return asked;
    await ledger.append({
      type: SYNC_EVENTS.setupAsked,
      body: { folder, answer: yes ? 'yes' : 'no' },
    });
    return undefined;
  });
  if (already !== undefined) {
    ctx.io.stdout(`this folder's question was answered already (${already})\n`);
    return;
  }
  if (!yes) {
    ctx.io.stdout(`recorded: not now; \`${COMMAND} sync\` sets this folder up at any time\n`);
    return;
  }
  await sync(ctx, undefined, { yes: true, folder });
}

export const syncCommand: CommandSpec = {
  name: 'sync',
  summary:
    'set this folder up from its history, or sync what is new since its last sync: `sync ["hint"] [--since 14d]` (e.g. when asked to resync)',
  needsHome: true,
  yours: (_args, options) => options.setupAnswer !== undefined,
  reads: (_args, options) =>
    options.list === true || options.show !== undefined || options.setupQuestion === true,
  // No `readsSpec`: even its reads start a parts host, so they never go through the daemon.
  terminal: (_args, options) =>
    options.yes === true ||
    options.list === true ||
    options.show !== undefined ||
    options.setupQuestion === true ||
    options.setupAnswer !== undefined
      ? undefined
      : { kind: 'prompt' },
  configure(command) {
    command
      .argument('[hint]', 'what to look for, e.g. "how I deploy" (with --show: the session)')
      .option('--since <when>', 'read from then, e.g. 14d or 2026-11-01, not only what is new')
      .option('--yes', 'start without asking')
      .option('--list', 'list what it would read and the estimate, and start nothing')
      .option(
        '--show <source>',
        'print a source with secrets removed: a tool (with a session id or memory), git or files',
      )
      .option('--folder <path>', 'the folder (default: the one it runs in)')
      .option('--setup-question', "the folder's first-run question, if it's still to be asked")
      .option('--setup-answer <yes|no>', "record the folder's first-run answer; yes syncs it");
  },
  async run(ctx, args, options) {
    const opts = options as SyncOptions;
    const hint = typeof args[0] === 'string' && args[0].trim() !== '' ? args[0] : undefined;
    const folder = syncFolder(ctx, opts.folder);
    if (opts.show !== undefined) return show(ctx, opts.show, hint, folder);
    if (opts.setupQuestion === true) {
      const question = await setupQuestion(ctx, folder);
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify(question ? { ask: true, question } : { ask: false })}\n`);
      } else if (question) {
        ctx.io.stdout(`${question}\n`);
      }
      return;
    }
    if (opts.setupAnswer !== undefined) return answerSetup(ctx, folder, opts.setupAnswer);
    return sync(ctx, hint, opts);
  },
};
