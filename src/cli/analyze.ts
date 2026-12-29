// `antctl analyze [--once | --ongoing [--schedule "<cron>"]]` (FR-14.11, FR-16.04, ADR-0026,
// ADR-0031; P11 point 0.17): the one command that names an example. On first use it copies the
// analyzer from the app's examples into your colony as a process (`analyzer`, or `analyzer-2`… when
// that name was used), through `create process --files` so its creation records where it came
// from; later runs use your copy. Then it fires it once (a `process.fired` row, by you), unless an
// analyzer task is open, which it continues instead: with the daemon on it waits until the task
// waits on you or ends, and with the daemon off it serves the run itself, as `check` does; then it
// prints the proposals and the `answer` line. `--ongoing` leaves it on a schedule (each evening by
// default) with the built-in `no-new-events` check and runs nothing now; `--once` sets it back and
// runs it. Yours only: a run can't start the analyzer as you.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SETTINGS_FILES, agentDir, settingsPath } from '../agents/files.js';
import { createProcess } from '../agents/create.js';
import { scheduleProblem } from '../agents/schedule.js';
import { openCredentialStore } from '../credentials/store.js';
import { CredentialValues } from '../credentials/values.js';
import { fireNow } from '../daemon/fire.js';
import { daemonIsUp } from '../desk/since.js';
import { AppError, EXIT, UsageError } from '../errors.js';
import { EXAMPLES_DIR } from '../example/index.js';
import { EXAMPLE_MANIFEST, checkExample } from '../example/manifest.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeRecorded } from '../history/recorder.js';
import type { ModHost } from '../host/client.js';
import { readLanes } from '../lanes/lanes-file.js';
import { REGISTRY_EVENTS, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import { PipeServer } from '../pipe/server.js';
import { outputsDir } from '../runs/folder.js';
import { startTask } from '../runs/start.js';
import type { Settings } from '../settings/settings.js';
import { coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { shortId } from './ids.js';
import { guardedLoader, withLedger } from './open.js';

/** The analyzer's folder in the app's examples (FR-16.04: the one example the harness names). */
const ANALYZER = 'analyzer';

/** When an ongoing analyzer runs, unless `--schedule` says otherwise: each evening. */
export const ANALYZE_SCHEDULE = '0 20 * * *';

/** The built-in check that skips an ongoing analyzer's firing while nothing new happened. */
const NO_NEW_EVENTS = 'no-new-events';

/** How often a wait for the daemon's run looks at the task (ms). */
const POLL_MS = 1000;

interface AnalyzeOptions {
  once?: boolean;
  ongoing?: boolean;
  schedule?: string;
}

/** Your current copy: the latest process created from the analyzer example that isn't retired. */
export async function currentCopy(ledger: Ledger): Promise<string | undefined> {
  const created = await ledger.history({ type: REGISTRY_EVENTS.processCreated });
  const agents = await ledger.agents();
  for (const row of [...created].reverse()) {
    const body = row.body as { name?: unknown; from?: unknown };
    if (typeof body.from !== 'string' || !body.from.startsWith(`${ANALYZER}@`)) continue;
    const agent = agents.find((one) => one.kind === 'process' && one.name === body.name);
    if (agent && agent.retiredAt === null) return agent.name;
  }
  return undefined;
}

/** `analyzer`, else `analyzer-2`, `analyzer-3`…: the first name never used (FR-14.12). */
async function freeName(ledger: Ledger, home: string): Promise<string> {
  const used = new Set((await ledger.agents()).map((agent) => agent.name));
  for (let n = 1; ; n++) {
    const name = n === 1 ? ANALYZER : `${ANALYZER}-${n}`;
    if (!used.has(name) && !existsSync(agentDir(home, 'process', name))) return name;
  }
}

/** Copies the analyzer from the app's examples into your colony (FR-14.11, FR-16.05). */
export async function copyAnalyzer(ctx: Context, ledger: Ledger): Promise<string> {
  const dir = path.join(ctx.io.examplesDir ?? EXAMPLES_DIR, ANALYZER);
  if (!existsSync(path.join(dir, EXAMPLE_MANIFEST))) {
    throw new AppError(`the analyzer isn't installed with this app: ${dir} is missing`, {
      fix: `reinstall ${COMMAND}, whose examples folder holds it`,
    });
  }
  const example = await checkExample(dir, ANALYZER);
  if (example.problems.length > 0 || !example.manifest) {
    throw new AppError(`the analyzer in ${dir} doesn't load: ${example.problems.join('; ')}`);
  }
  const name = await freeName(ledger, ctx.home.dir);
  const { file: lanes } = await readLanes(ctx.home.dir);
  await createProcess(
    { home: ctx.home.dir, lanes, loader: guardedLoader(ctx, ledger), ledger },
    {
      name,
      reportTo: 'you',
      mode: 'once',
      // Its trigger, besides `analyze`: a message to it, so nothing runs until it's asked.
      messages: true,
      tier: example.manifest.suggests?.tier ?? 'mid',
      files: path.join(dir, 'files'),
    },
  );
  ctx.io.stdout(`copied the analyzer from ${dir} into processes/${name}/\n`);
  return name;
}

/** Sets the copy ongoing on `schedule` with the `no-new-events` check, or back to once. */
async function setMode(
  ledger: Ledger,
  home: string,
  name: string,
  ongoing: { schedule: string } | undefined,
): Promise<void> {
  const file = path.join(agentDir(home, 'process', name), SETTINGS_FILES.process);
  await writeRecorded(ledger, home, async () => {
    await editTomlFile(
      file,
      ongoing
        ? [
            { path: ['mode'], value: 'ongoing' },
            { path: ['skip_if'], value: NO_NEW_EVENTS },
            { path: ['when', 'schedule'], value: ongoing.schedule },
          ]
        : [
            { path: ['mode'], value: 'once' },
            { path: ['skip_if'], value: null },
            { path: ['when', 'schedule'], value: null },
          ],
    );
    return [settingsPath('process', name)];
  });
}

/** The copy's open task, if any: one that isn't final. */
export async function openTask(ledger: Ledger, name: string): Promise<TaskRow | undefined> {
  const goal = await ledger.processGoal(name);
  if (!goal) return undefined;
  return (await ledger.tasks({ goal: goal.id })).find(
    (task) => task.owner === `process:${name}` && !isFinalTask(task.state),
  );
}

/** States in which the task needs no more runs until someone acts. */
function settled(state: string): boolean {
  return isFinalTask(state) || state === 'waiting-decision' || state === 'awaiting-assigner';
}

/** Serves the task's runs here, as `check` does, while the daemon is off (ADR-0027). */
async function serve(
  ctx: Context,
  ledger: Ledger,
  host: ModHost,
  settings: Settings,
  id: string,
): Promise<void> {
  const core = ledger.as(coreCaller());
  const pipe = await PipeServer.start({ ledger: core });
  try {
    for (let starts = 0; starts < 3; starts++) {
      const task = (await core.task(id))!;
      if (task.state !== 'queued') return;
      await startTask(
        {
          home: ctx.home.dir,
          homedir: ctx.io.homedir,
          env: ctx.io.env,
          settings,
          ledger: core,
          host,
          receiver: pipe,
          loader: guardedLoader(ctx, ledger),
          notice: (line) => ctx.io.stderr(`${line}\n`),
          ...(ctx.io.browser ? { browser: ctx.io.browser } : {}),
          // Stored passwords are hidden from the model, as the helper does it (P78).
          credentials: new CredentialValues(
            () => ctx.io.credentialStore?.() ?? openCredentialStore(ctx.io.env),
            core,
            ctx.home.dir,
            ctx.io.env,
          ),
        },
        { task },
      );
    }
  } finally {
    await pipe.stop();
  }
}

/** Waits for the daemon to run the task until it waits on you or ends. */
async function waitFor(ctx: Context, ledger: Ledger, id: string): Promise<void> {
  let stopped = false;
  const unhook = ctx.io.signals?.(() => {
    stopped = true;
  });
  try {
    ctx.io.stderr(
      `the background helper runs task ${shortId(id)}; waiting for it (Ctrl+C stops waiting)\n`,
    );
    while (!stopped && !settled((await ledger.task(id))!.state)) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    unhook?.();
  }
}

/** The proposals' first lines, from the task's outputs folder. */
function proposals(home: string, task: string): string[] {
  const dir = path.join(outputsDir(home, task), 'proposals');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
    .map((name) => {
      const file = path.join(dir, name, 'proposal.md');
      const first = existsSync(file)
        ? (readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .find((line) => line.trim() !== '') ?? '')
        : '';
      return `  ${first.replace(/^#+\s*/, '') || `${name}. (no proposal.md)`}  ${path.join(dir, name)}`;
    });
}

/** What the task came to, as lines: the proposals and the `answer` line, or its end. */
async function outcomeLines(ledger: Ledger, home: string, id: string): Promise<string[]> {
  const task = (await ledger.task(id))!;
  const lines = [`analyzer task ${shortId(id)} is ${task.state}`];
  const found = proposals(home, id);
  if (found.length > 0) lines.push('proposals:', ...found);
  const request = (await ledger.requests({ task: id, state: 'open' }))[0];
  if (request) {
    lines.push(
      `it asks: ${request.question}`,
      `answer with: ${COMMAND} answer ${shortId(request.id)} "<numbers, or none>"`,
    );
  } else if (isFinalTask(task.state)) {
    const run = (await ledger.runs(id)).at(-1);
    const report = run ? await ledger.report(run.id) : undefined;
    if (report) lines.push(`it reported ${report.status ?? '?'}: ${report.summary ?? ''}`);
  } else if (task.state === 'awaiting-assigner') {
    lines.push(`it waits for you: \`${COMMAND} task ${shortId(id)}\` shows why`);
  }
  return lines;
}

async function analyze(ctx: Context, options: AnalyzeOptions): Promise<void> {
  if (options.once && options.ongoing) {
    throw new UsageError('--once and --ongoing are each other’s opposite; give one');
  }
  if (options.schedule !== undefined && !options.ongoing) {
    throw new UsageError('--schedule goes with --ongoing');
  }
  const schedule = options.schedule ?? ANALYZE_SCHEDULE;
  const problem = options.ongoing ? scheduleProblem(schedule) : undefined;
  if (problem) throw new UsageError(`--schedule: ${problem}`);
  const settings = await ctx.settings();
  const lines = await withLedger(ctx, (ledger) =>
    withHost(
      ctx,
      async (host) => {
        ledger.onlyYou('analyze');
        const name = (await currentCopy(ledger)) ?? (await copyAnalyzer(ctx, ledger));
        if (options.ongoing) {
          await setMode(ledger, ctx.home.dir, name, { schedule });
          return [
            `${name} runs on "${schedule}", skipped with no run while nothing new is in the ledger (${NO_NEW_EVENTS}); \`${COMMAND} analyze --once\` sets it back`,
          ];
        }
        if (options.once) await setMode(ledger, ctx.home.dir, name, undefined);
        const core = ledger.as(coreCaller());
        let task = await openTask(core, name);
        if (task) {
          ctx.io.stderr(`continuing ${name}'s open task ${shortId(task.id)} (${task.state})\n`);
        } else {
          const fired = await fireNow(
            {
              ledger: core,
              home: ctx.home.dir,
              loader: guardedLoader(ctx, ledger),
              host,
              settings,
              log: () => undefined,
            },
            name,
          );
          task = (await core.task(fired))!;
          ctx.io.stderr(`fired ${name}: task ${shortId(task.id)}\n`);
        }
        if (!settled(task.state)) {
          if (await daemonIsUp(core)) await waitFor(ctx, core, task.id);
          else await serve(ctx, ledger, host, settings, task.id);
        }
        return outcomeLines(core, ctx.home.dir, task.id);
      },
      settings,
    ),
  );
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  if (lines[0]?.endsWith(' failed')) {
    throw new AppError('the analyzer failed', { exitCode: EXIT.failed });
  }
}

export const analyzeCommand: CommandSpec = {
  name: 'analyze',
  summary:
    'run the analyzer once and list its proposals, or leave it running on a schedule (copied from the examples on first use)',
  needsHome: true,
  configure(command) {
    command
      .option('--once', 'run it once now, and set it back from ongoing')
      .option(
        '--ongoing',
        `leave it running on a schedule, skipped while nothing new happened (${NO_NEW_EVENTS})`,
      )
      .option('--schedule <cron>', `with --ongoing: when it runs (default "${ANALYZE_SCHEDULE}")`);
  },
  async run(ctx, _args, options) {
    return analyze(ctx, options as AnalyzeOptions);
  },
};
