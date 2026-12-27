// `antctl sync ["hint"] [--since <when>] [--yes]` (FR-14.13–FR-14.15, FR-15.24; ADR-0034): sets the
// current folder (its space) up from its history, or syncs it with what's new since its last sync.
// It lists what's new in each source, shows the estimate, asks `Start? Y/n` in your terminal unless
// `--yes`, and then fires the analyzer (copied from the examples on first use, as `antctl analyze`
// does) with the sources, the hint, the folder and the colony's persons, processes and projects in
// its brief, and a `sync.requested` row with them (never their text). With nothing new it fires
// nothing. The task is the calling session's, so the proposals come to it. The daemon is started
// when it's off, since the analyzer hands the sessions to bare tasks.
// - `--list` prints what a sync would read and its estimate, and starts nothing.
// - `--show <source> [<session>|memory]` prints one source's text with secrets removed, each line
//   marked so the run's logs keep "session text not kept" instead (ADR-0034 points 5 and 6); a run
//   on a lane of another vendor than the session's is refused.
// - `--setup-answer yes|no` answers the first-run offer (`sync/offer.ts`; FR-15.24, ADR-0034
//   point 8): recorded as `folder.setup_asked`. Yes syncs, and is recorded once the sync has started
//   or found nothing new, so one that fails leaves the folder unanswered; a later yes syncs too.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { Option } from 'commander';
import { FLOWS_FOLDER } from '../agents/files.js';
import { personPlaces } from '../agents/person-projects.js';
import { daemonIsUp } from '../desk/since.js';
import { spaceOf } from '../desk/space.js';
import { fireNow } from '../daemon/fire.js';
import { RefusedError, UsageError } from '../errors.js';
import type { ModHost } from '../host/client.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { projectSession } from '../sessions/route.js';
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { mustSee, visibleFor } from '../ledger/visible.js';
import { projectOfFolder } from '../sync/proposals.js';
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
import { storedPatterns } from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';
import { guardedLoader, hiddenNote, storedValuesToSend, withLedger } from './open.js';
import { callingSession } from './session.js';

interface SyncOptions {
  since?: string;
  yes?: boolean;
  list?: boolean;
  show?: string;
  folder?: string;
  setupAnswer?: string;
  /** The proposals go to the project's open agent session, not to the caller (the UI's button). */
  forProject?: boolean;
  /** Called once the sync has started or found nothing new, with the ledger open as the caller. */
  done?: (ledger: Ledger) => Promise<void>;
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

/** The names of the colony's flows. */
function flowNames(home: string): string[] {
  try {
    return readdirSync(path.join(home, FLOWS_FOLDER))
      .filter((file) => file.endsWith('.toml'))
      .map((file) => path.basename(file, '.toml'))
      .sort();
  } catch {
    return [];
  }
}

/** The project of `folder` with the companies it allows, when it limits them. */
async function limitedProject(
  ledger: Ledger,
  folder: string,
): Promise<{ name: string; allowed: string[] } | undefined> {
  const name = projectOfFolder(await ledger.projects(), folder);
  if (name === undefined) return undefined;
  const allowed = await allowedCompanies(ledger, name);
  return allowed === undefined ? undefined : { name, allowed };
}

/** The lanes a flow's step may run on now, each with its vendor and tier. */
async function readyLanes(
  core: Ledger,
  home: string,
  allowed: readonly string[] | undefined,
): Promise<string[]> {
  const { file } = await readLanes(home);
  const states = await core.laneStates();
  return Object.entries(file.lanes)
    .filter(
      ([name, lane]) => states.get(name)?.state === 'ready' && !outsiders(allowed, lane).length,
    )
    .map(([name, lane]) => `${name} (${lane.vendor}, ${lane.tier})`);
}

/** The ready setups that fit `folder` now, each with the models it would get and what it asks. */
async function fittingSetups(ctx: Context, core: Ledger, folder: string): Promise<string[]> {
  const { readSetups } = await import('../setups/read.js');
  const { fitHere } = await import('../setups/plan.js');
  const { placeOf, setupsDir } = await import('./setups.js');
  const place = await placeOf(ctx, core, folder);
  const lines: string[] = [];
  for (const setup of await readSetups(setupsDir(ctx))) {
    const fit = await fitHere(core, setup, place);
    if (!fit.fits) continue;
    const models = Object.entries(fit.models).map(([slot, lane]) => `${slot} ${lane}`);
    const blanks = Object.entries(setup.setup.blanks).map(
      ([name, blank]) =>
        `${name} "${blank.ask}" (${blank.default === undefined ? 'no default' : `default: ${blank.default}`})`,
    );
    lines.push(
      `- ${setup.name}. Fits: ${setup.setup.fits} Models: ${models.join(', ') || 'none'}. Blanks: ${blanks.join('; ') || 'none'}.`,
    );
  }
  return lines;
}

/** The analyzer's brief for this sync: the folder, the sources, the hint and what the colony has. */
async function briefText(
  ctx: Context,
  core: Ledger,
  plan: SyncPlan,
  lanes: ReadonlyMap<string, string>,
): Promise<{ text: string; colony: Record<string, string[]> }> {
  const home = ctx.home.dir;
  const setups = await fittingSetups(ctx, core, plan.folder);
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
  const sessions = plan.sources.reduce((sum, source) => sum + source.sessions.length, 0);
  const text = [
    `This firing is a sync of the folder ${plan.folder}: follow your flow's "A sync" part.`,
    plan.hint ? `The hint: "${plan.hint}".` : 'No hint was given.',
    `The colony has persons: ${colony.persons.join(', ') || 'none'}; processes: ${colony.processes.join(', ') || 'none'}; projects: ${colony.projects.join(', ') || 'none'}.`,
    `Its flows: ${flowNames(home).join(', ') || 'none'}.`,
    `Ready lanes (vendor, tier): ${(await readyLanes(core, home, (await limitedProject(core, plan.folder))?.allowed)).join(', ') || 'none'}.`,
    `Ready setups that fit this folder:${setups.length === 0 ? ' none.' : ''}`,
    ...setups,
    `The sources, ${sessions} session(s) in all, in batches, each with the lane to summarise it on:`,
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
    await mustSee(
      await visibleFor(ledger, ctx.home.dir),
      projectOfFolder(await core.projects(), folder),
    );
    await settleCursors(core, folder);
    const plan = await syncPlan(deps, { folder, since, hint });
    const lanes = await syncLanes(deps, folder, plan);
    const estimated = estimate(plan, lanes);
    if (ctx.json && options.list) {
      ctx.io.stdout(
        `${JSON.stringify({ ...planBody(plan), estimate: estimated, anything: plan.anything, ready: lanes.size > 0 }, null, 2)}\n`,
      );
      return false;
    }
    ctx.io.stdout(
      planLines(plan)
        .map((line) => `${line}\n`)
        .join(''),
    );
    if (!plan.anything) {
      ctx.io.stdout('nothing new to read since the last sync; nothing started\n');
      await options.done?.(ledger);
      return false;
    }
    ctx.io.stdout(`estimate: ${estimated.text}\n`);
    if (options.list) return false;
    if (lanes.size === 0) {
      const limited = await limitedProject(core, folder);
      throw new RefusedError(
        limited
          ? `no lane is ready that project ${limited.name} allows (only ${limited.allowed.join(', ')} may see it, both who makes a model and who runs it)`
          : "no lane is ready to read this folder's history on",
        {
          fix: `turn a tool on with \`${COMMAND} lane resume <tool>\`, or set \`[sync] lane\``,
        },
      );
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
    // Before anything starts: what the analyzer is given must have the stored passwords hidden.
    const stored = await storedValuesToSend(ctx, ledger);
    const name = (await currentCopy(core)) ?? (await copyAnalyzer(ctx, ledger));
    const busy = await openTask(core, name);
    if (busy) {
      throw new RefusedError(
        `the analyzer's task ${shortId(busy.id)} is still ${busy.state}; sync again once it ends`,
        { fix: `\`${COMMAND} task ${shortId(busy.id)}\` shows what it waits for` },
      );
    }
    const brief = await briefText(ctx, core, plan, lanes);
    const extra = redactText(brief.text, storedPatterns(stored)).value;
    const note = hiddenNote(extra);
    if (note !== undefined) ctx.io.stdout(`${note}\n`);
    const caller = ledger.verifiedCaller;
    const by = caller.kind === 'local' || caller.kind === 'owner' ? 'you' : actorOf(caller);
    const open = options.forProject ? await projectSession(core, folder) : undefined;
    const limited = await limitedProject(core, folder);
    const noted = options.forProject
      ? open && { session: open }
      : await callingSession(ctx, ledger, { join: true });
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
      {
        text: `\`${COMMAND} sync\` of ${folder}`,
        extra,
        detail: { sync: folder },
        session: noted?.session.id,
        // Its task is in a limited project, so every model it uses is checked against it.
        project: limited?.name,
      },
    );
    await core.append({
      type: SYNC_EVENTS.requested,
      body: { ...planBody(plan), task, analyzer: name, by, ...brief.colony },
    });
    await options.done?.(ledger);
    const short = shortId(task);
    ctx.io.stdout(
      noted
        ? `fired ${name}: task ${short}\n` +
            `run \`${COMMAND} wait ${short}\` in the background: it comes back with the proposals. Then show the user ` +
            `each one in plain words (what was seen, what it does, who does it, the cost), and run ` +
            `\`${COMMAND} decide\` with their choice only after their answer.\n`
        : `fired ${name}: task ${short}; its proposals come to your inbox as one request\n`,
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
    await mustSee(
      await visibleFor(ledger, ctx.home.dir),
      projectOfFolder(await ledger.projects(), folder),
    );
    const hidden = await storedValuesToSend(ctx, ledger);
    const shown = await showText({ ...deps, hidden }, { folder, source, session });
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
  // Blank lines say nothing, and each would cost its mark.
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) lines.push('(nothing)');
  ctx.io.stdout(lines.map((line) => `${SESSION_TEXT_MARK} ${line}\n`).join(''));
  const note = hiddenNote(text);
  if (note !== undefined) ctx.io.stderr(`${note}\n`);
}

async function recordAnswer(ledger: Ledger, folder: string, answer: 'yes' | 'no'): Promise<void> {
  await ledger.append({ type: SYNC_EVENTS.setupAsked, body: { folder, answer } });
}

/** Records the first-run answer for `folder`; yes syncs it with `--yes` first. */
export async function answerSetup(
  ctx: Context,
  folder: string,
  answer: string,
  forProject = false,
): Promise<void> {
  const said = answer.trim().toLowerCase();
  const yes = ['', 'y', 'yes'].includes(said);
  if (!yes && !['n', 'no'].includes(said)) {
    throw new UsageError(`--setup-answer is yes or no, not "${answer}"`);
  }
  const already = await withLedger(ctx, async (ledger) => {
    ledger.onlyYou('sync --setup-answer');
    const asked = await setupAnswer(ledger, folder);
    if (!yes && asked === undefined) await recordAnswer(ledger, folder, 'no');
    return asked;
  });
  if (!yes) {
    ctx.io.stdout(
      already === undefined
        ? `recorded: not now; \`${COMMAND} sync\` sets this folder up at any time\n`
        : `this folder's question was answered already (${already})\n`,
    );
    return;
  }
  await sync(ctx, undefined, {
    yes: true,
    folder,
    forProject,
    ...(already === 'yes' ? {} : { done: (ledger) => recordAnswer(ledger, folder, 'yes') }),
  });
}

export const syncCommand: CommandSpec = {
  name: 'sync',
  summary:
    'set this folder up from its history, or sync what is new since its last sync: `sync ["hint"] [--since 14d]` (e.g. when asked to resync)',
  needsHome: true,
  yours: (_args, options) => options.setupAnswer !== undefined,
  reads: (_args, options) => options.list === true || options.show !== undefined,
  // No `readsSpec`: even its reads start a parts host, so they never go through the daemon.
  terminal: (_args, options) =>
    options.yes === true ||
    options.list === true ||
    options.show !== undefined ||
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
      .option('--setup-answer <yes|no>', "record the folder's first-run answer; yes syncs it")
      .addOption(new Option('--for-project').hideHelp());
  },
  async run(ctx, args, options) {
    const opts = options as SyncOptions;
    const hint = typeof args[0] === 'string' && args[0].trim() !== '' ? args[0] : undefined;
    const folder = syncFolder(ctx, opts.folder);
    if (opts.show !== undefined) return show(ctx, opts.show, hint, folder);
    if (opts.setupAnswer !== undefined) {
      return answerSetup(ctx, folder, opts.setupAnswer, opts.forProject);
    }
    return sync(ctx, hint, opts);
  },
};
