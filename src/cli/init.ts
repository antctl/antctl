import type { ToolReport } from '../adapters/detect.js';
import { findingLine, type Finding } from '../doctor/doctor.js';
import { AppError, UsageError } from '../errors.js';
import { isMainColony } from '../home/home.js';
import { coloniesFile, noteColonyOpened } from '../home/known.js';
import { closeNest } from '../home/private.js';
import { setUpFolder, type SetUp } from '../home/setup.js';
import { pruneFullLogs } from '../runs/prune.js';
import { countsText } from '../lanes/upkeep.js';
import { LANES_FILE, readLanes } from '../lanes/lanes-file.js';
import { COLONY_ENV, COMMAND } from '../name.js';
import { testLanes, verdictCounts } from './check.js';
import type { CheckResult } from '../runs/check.js';
import type { CommandSpec, Context } from './context.js';
import { doctorChecks } from './doctor.js';
import { endLeftovers } from './leftovers.js';
import type { LaneStateChange } from '../ledger/ledger.js';
import { appFacts, redactionNotices, withLedger } from './open.js';
import { sizeText } from '../units.js';

const lines = (out: string[]): string => out.map((line) => `${line}\n`).join('');

/** How long a question at first run waits for an answer before taking the default. */
const ASK_MS = 10 * 60_000;

/** `a, b and c`. */
function listed(names: readonly string[]): string {
  return names.length <= 1
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

/** How to get an agent tool ready, one line per tool that isn't (FR-15.17). */
function fixes(reports: readonly ToolReport[]): string[] {
  return reports
    .filter((report) => report.status !== 'ready')
    .map((report) => `  ${report.label}: ${report.fix ?? report.message ?? report.status}`);
}

/** The end of the tools progress line: how many are ready, and any that's installed but not usable. */
function toolsFound(reports: readonly ToolReport[]): string {
  const ready = reports.filter((report) => report.status === 'ready');
  const loggedOut = reports.filter((report) => report.status === 'not-logged-in');
  const found =
    ready.length === 0
      ? 'none ready'
      : `${ready.length} found: ${listed(ready.map((r) => r.label))}`;
  const out = loggedOut.map((r) => `${r.label} isn't logged in`);
  return [found, ...out].join('; ');
}

/** A tool's lanes added now, said as models: `21 models` or `1 model`. */
function models(n: number): string {
  return `${n} model${n === 1 ? '' : 's'}`;
}

/**
 * The tools named by what you typed: numbers from the list, or tools' names or labels, separated
 * by spaces or commas. `all` (or nothing typed) is every one; undefined when nothing matched.
 */
export function toolsFromAnswer(
  answer: string,
  ready: readonly ToolReport[],
): string[] | undefined {
  const words = answer
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (words.length === 0 || (words.length === 1 && words[0] === 'all')) {
    return ready.map((report) => report.tool);
  }
  const chosen = new Set<string>();
  for (const word of words) {
    const at = /^\d+$/.test(word) ? Number(word) - 1 : -1;
    const report =
      ready[at] ??
      ready.find(
        (r) =>
          r.tool.toLowerCase() === word ||
          r.label.toLowerCase() === word ||
          r.label.toLowerCase().split(/\s+/)[0] === word,
      );
    if (report) chosen.add(report.tool);
  }
  return chosen.size === 0 ? undefined : ready.filter((r) => chosen.has(r.tool)).map((r) => r.tool);
}

/** True when init can ask you something: your terminal, and a way to read a line from it. */
function canAsk(ctx: Context): boolean {
  return ctx.io.isTerminal === true && ctx.io.readLine !== undefined;
}

/** Asks `question` on stderr and returns the line typed; undefined when none came. */
async function ask(ctx: Context, question: string): Promise<string | undefined> {
  ctx.io.stderr(question);
  const answer = await ctx.io.readLine!(ASK_MS);
  if (answer === undefined) ctx.io.stderr('\n');
  return answer;
}

/**
 * The tools a question is about (FR-15.25): on a new colony every ready tool, when there's more
 * than one to choose from; on a colony that was there, only a tool that became ready since (all its
 * lanes added now).
 */
async function toolsToAsk(
  ctx: Context,
  ready: readonly ToolReport[],
  result: SetUp,
  fresh: boolean,
): Promise<ToolReport[]> {
  if (fresh) return ready.length > 1 ? [...ready] : [];
  const { file } = await readLanes(ctx.home.dir);
  return ready.filter((report) => {
    const added = result.lanesAdded.filter((lane) => lane.tool === report.tool).length;
    const all = Object.values(file.lanes).filter((lane) => lane.tool === report.tool).length;
    return added > 0 && added === all;
  });
}

/**
 * The tools you use among `asked` (R04 decision 1, FR-15.25), asked in your terminal, all of them
 * chosen to start with; undefined when nothing was asked or answered.
 */
async function askTools(ctx: Context, asked: readonly ToolReport[]): Promise<string[] | undefined> {
  if (asked.length === 0) return undefined;
  if (asked.length === 1) {
    const answer = await ask(
      ctx,
      `${asked[0]!.label} is ready now. Do you use it? Only then does it get work. [Y/n] `,
    );
    if (answer === undefined) return undefined;
    return /^\s*no?\s*$/i.test(answer) ? [] : [asked[0]!.tool];
  }
  const choices = asked.map((report, at) => `${at + 1}. ${report.label}`).join('   ');
  const answer = await ask(
    ctx,
    `Which of these agent tools do you use? Only those get work.\n  ${choices}\nType numbers or names (e.g. 1 3), or press Enter for all: `,
  );
  if (answer === undefined) return undefined;
  const tools = toolsFromAnswer(answer, asked);
  if (!tools) ctx.io.stderr(`"${answer.trim()}" names none of them, so all of them get work\n`);
  return tools;
}

/**
 * Switches tools on or off by your answer: the lanes of each tool in `asked` you don't use are
 * paused by you (one switch per tool, FR-15.25, recorded as lane-state rows), and with `--tools`
 * a tool you name is switched back on. Returns the tools switched off.
 */
async function switchTools(
  ctx: Context,
  asked: readonly ToolReport[],
  on: readonly string[],
  resume: boolean,
): Promise<string[]> {
  const { file } = await readLanes(ctx.home.dir);
  const off = asked.filter((report) => !on.includes(report.tool)).map((r) => r.tool);
  const changes = Object.entries(file.lanes).flatMap(([lane, spec]): LaneStateChange[] => {
    if (off.includes(spec.tool)) {
      return [{ lane, pause: 'you', reason: `${COMMAND} init: a tool you don't use` }];
    }
    if (resume && on.includes(spec.tool)) {
      return [{ lane, reason: `${COMMAND} init --tools`, clears: ['you'], only: ['paused'] }];
    }
    return [];
  });
  if (changes.length > 0) await withLedger(ctx, (ledger) => ledger.setLaneStates(changes));
  return off;
}

/** The ready tools switched on: those with a lane you haven't paused. */
async function toolsOn(ctx: Context, ready: readonly ToolReport[]): Promise<string[]> {
  const { file } = await readLanes(ctx.home.dir);
  const states = await withLedger(ctx, (ledger) => ledger.laneStates(), { snapshot: false });
  return ready
    .map((report) => report.tool)
    .filter((tool) =>
      Object.entries(file.lanes).some(
        ([lane, spec]) => spec.tool === tool && !states.get(lane)?.pauses.includes('you'),
      ),
    );
}

/** The detail lines of running init again on a colony that was there (FR-15.18). */
function againLines(ctx: Context, result: SetUp): string[] {
  const out: string[] = [];
  if (result.outside.length > 0) {
    out.push(
      `recorded ${result.outside.length} change(s) made to your folder since it was last seen`,
    );
  }
  const folders = result.folders.filter((folder) => folder !== '.');
  if (folders.length > 0) out.push(`created folders: ${folders.join(', ')}`);
  if (result.files.length > 0) out.push(`created files: ${result.files.join(', ')}`);
  if (result.ledgerCreated) {
    out.push(`created the ledger (owner ${result.owner}, machine ${result.machine})`);
  }
  const recorded = result.recorded.length + (result.upkeep?.recorded.length ?? 0);
  if (recorded > 0) out.push(`recorded ${recorded} file(s) in their history`);
  if (result.lanesAdded.length > 0) out.push(`added ${models(result.lanesAdded.length)}`);
  const nothingNew =
    result.folders.length === 0 &&
    result.files.length === 0 &&
    !result.ledgerCreated &&
    result.lanesAdded.length === 0;
  if (nothingNew) out.push(`nothing to add: ${ctx.home.dir} has everything`);
  if (result.upkeep && Object.keys(result.upkeep.counts).length > 0) {
    out.push(
      `models: ${countsText(result.upkeep.counts)} (\`${COMMAND} status --lanes\` lists them)`,
    );
  }
  return out;
}

/**
 * Problems found, each on its own line; warnings are left to `antctl doctor` (FR-15.26), and so is
 * the Node version note (P19 point 11).
 */
function problemLines(findings: readonly Finding[]): string[] {
  return findings
    .filter((finding) => finding.level === 'problem' && finding.check !== 'node')
    .map((finding) => `  ${findingLine(finding)}`);
}

/** What `init --json` prints (FR-15.27): one object, and no other text on standard output. */
interface InitJson {
  colony: string;
  /** Doctor's real problems; `antctl doctor --json` has every finding. */
  problems: Finding[];
  tools: { tool: string; label: string; status: string; partial?: string; on: boolean }[];
  created: { folders: string[]; files: string[]; ledger: boolean };
  modelsAdded: number;
  switchedOff: string[];
  /** The test tasks' results; null when none ran. */
  tests: CheckResult[] | null;
  lanesError?: string;
}

// `antctl init` (P01 phase 8, P03 phase 6, P04 phase 9; FR-15.14–FR-15.18, FR-15.25–FR-15.27,
// FR-08.07; R05 M1, M3, decision 4): step 1 runs doctor's checks, agent tools included, and prints
// short progress lines with only the real problems (`antctl doctor` shows every check, FR-15.26);
// step 2 creates what's missing in your colony, writes a lane for each model of each ready tool
// into lanes.toml, sets each lane's state, and changes nothing you wrote; step 3, in your terminal,
// asks which tools you use (on a new colony, or about a tool that became ready since) and switches
// the others off (FR-15.25); step 4 offers a tiny test task on each tool you use, its rough cost
// said, and runs them only on a yes, or with `--check` (FR-15.16). With no terminal to ask, no tool
// is switched off and no test runs. A failed test doesn't fail init. With no tool ready, init stops
// after step 2, asks nothing and says how to fix it (FR-15.17). Step 2 also adds the folder to your
// per-user list of colonies, so a console elsewhere can open it (FR-15.21).
export const initCommand: CommandSpec = {
  name: 'init',
  summary: `set ${COMMAND} up (your first command does it for you), or add what's missing`,
  needsHome: false,
  configure(command) {
    command
      .option(
        '--tools <names>',
        'the agent tools you use, e.g. claude-code,codex, or all; the others are switched off',
      )
      .option('--check', 'run a tiny test task on each tool you use, without asking')
      .option('--no-check', "don't offer the test tasks");
  },
  async run(ctx, _args, options) {
    // With --json nothing is asked and only the one object is printed (FR-15.27).
    const json = ctx.json;
    const write = (text: string): void => {
      if (!json) ctx.io.stdout(text);
    };
    const asking = !json && canAsk(ctx);
    write('checking this machine… ');
    let machineDone = false;
    const { findings, reports, settings } = await doctorChecks(ctx, {
      forInit: true,
      onTools: (machine) => {
        const problems = machine.filter((finding) => finding.level === 'problem').length;
        write(`${problems === 0 ? 'ok' : `${problems} problem(s)`}\nchecking your agent tools… `);
        machineDone = true;
      },
    });
    if (!machineDone) write('\n');
    write(`${toolsFound(reports)}\n`);
    const partial = reports
      .filter((report) => report.status === 'ready' && report.partial !== undefined)
      .map(
        (report) =>
          `  ${report.label}: ${report.partial}; \`${COMMAND} init\` again later adds the rest`,
      );
    write(lines([...partial, ...problemLines(findings)]));
    const blocking = findings.filter((finding) => finding.blocksInit);
    if (blocking.length > 0) {
      throw new AppError(
        `won't set up ${ctx.home.dir}: ${json ? blocking[0]!.message : 'see the problem above'}`,
        {
          fix: blocking[0]!.fix,
        },
      );
    }

    // Before anything is written there: the nest is made closed to other users.
    const closed = closeNest(ctx.io, ctx.home.dir, { make: true });
    if (closed !== undefined) ctx.io.stderr(`${closed}\n`);
    write(`setting up ${ctx.home.dir}… `);
    const result = await setUpFolder(ctx.home.dir, ctx.caller(), {
      settings,
      reports,
      app: appFacts(ctx),
    });
    // A colony made now, or one that was there: the first gets one line, the second what changed.
    const fresh = result.ledgerCreated && result.files.includes(LANES_FILE);
    write(fresh ? `done (${models(result.lanesAdded.length)})\n` : 'checked\n');
    // Your per-user list of colonies gains this one, so a console elsewhere can open it
    // (FR-15.21); a list that can't be written doesn't fail init.
    await noteColonyOpened(coloniesFile(ctx.io.env, ctx.io.homedir), ctx.home.dir).catch(
      (error: unknown) =>
        ctx.io.stderr(
          `warning: ${ctx.home.dir} wasn't added to your list of colonies: ${error instanceof Error ? error.message : String(error)}\n`,
        ),
    );
    const out: string[] = [];
    const upkeepRecorded = result.upkeep?.recorded ?? [];
    for (const line of redactionNotices([
      ...result.outside,
      ...result.recorded,
      ...upkeepRecorded,
    ])) {
      ctx.io.stderr(`${line}\n`);
    }
    // What agents can reach is said once per folder, on its first job (P30 point 5), not here.
    if (!fresh) out.push(...againLines(ctx, result));
    if (result.lanesError) {
      out.push(
        `lanes.toml wasn't changed: ${result.lanesError.message}; fix it, then run init again`,
      );
    }
    // Full logs past `[logs] full_log_days`, which the daemon deletes once a day (FR-12.08).
    const pruned = pruneFullLogs(ctx.home.dir, settings.logs.fullLogDays);
    if (pruned.files.length > 0) {
      out.push(
        `deleted ${pruned.files.length} full log(s) older than ${settings.logs.fullLogDays} days (${sizeText(pruned.bytes)})`,
      );
    }
    // A colony other than `main`: the line that makes it the default (DESIGN A8), never set for you.
    if (ctx.home.source !== 'env' && !isMainColony(ctx.home.dir, ctx.io)) {
      out.push(
        `to use it by default, set ${COLONY_ENV}=${ctx.home.given ?? ctx.home.dir} in your shell (or pass --colony each time)`,
      );
    }
    const ready = reports.filter((report) => report.status === 'ready');
    const shown: InitJson = {
      colony: ctx.home.dir,
      problems: findings.filter((finding) => finding.level === 'problem'),
      tools: reports.map((report) => ({
        tool: report.tool,
        label: report.label,
        status: report.status,
        ...(report.partial !== undefined ? { partial: report.partial } : {}),
        on: false,
      })),
      created: { folders: result.folders, files: result.files, ledger: result.ledgerCreated },
      modelsAdded: result.lanesAdded.length,
      switchedOff: [],
      tests: null,
      ...(result.lanesError ? { lanesError: result.lanesError.message } : {}),
    };
    const finish = (): void => {
      if (json) ctx.io.stdout(`${JSON.stringify(shown, null, 2)}\n`);
    };
    if (ready.length === 0) {
      out.push(
        'no agent tool is ready, so init stops here; to get one ready:',
        ...fixes(reports),
        `then run \`${COMMAND} init\` again to add its models`,
      );
      write(lines(out));
      await withLedger(ctx, (ledger) => endLeftovers(ctx, ledger, 'init'), { snapshot: false });
      finish();
      return;
    }
    write(lines(out));

    // Step 3: which tools get work, the ones you use; the others are switched off (FR-15.25).
    if (!result.lanesError) {
      const given = typeof options.tools === 'string' ? options.tools : undefined;
      let asked: ToolReport[] = [];
      let chosen: string[] | undefined;
      if (given !== undefined) {
        asked = ready;
        chosen = toolsFromAnswer(given, ready);
        if (!chosen) {
          throw new UsageError(`--tools ${given}: no ready agent tool by that name`, {
            fix: `name one or more of ${ready.map((r) => r.tool).join(', ')}, or all`,
          });
        }
      } else if (asking) {
        asked = await toolsToAsk(ctx, ready, result, fresh);
        chosen = await askTools(ctx, asked);
      }
      if (chosen) {
        const off = await switchTools(ctx, asked, chosen, given !== undefined);
        shown.switchedOff = off;
        const label = (tool: string): string => ready.find((r) => r.tool === tool)!.label;
        if (off.length > 0) {
          write(
            `switched off: ${listed(off.map(label))} (\`${COMMAND} lane resume <tool>\` switches one on)\n`,
          );
        }
      }
    }
    const on = await toolsOn(ctx, ready);
    for (const tool of shown.tools) tool.on = on.includes(tool.tool);

    // Step 4, only on a yes (FR-15.16): `--check`, or your answer in your terminal.
    let check = options.check === true && !result.lanesError && on.length > 0;
    if (options.check === undefined && !result.lanesError && asking && on.length > 0) {
      // No token counts here (P19 point 11): plain words for the question.
      const answer = await ask(
        ctx,
        `Run a tiny test task on ${on.length === 1 ? 'it' : 'each'} to see it work? It uses a little of your plan. [y/N] `,
      );
      check = /^\s*y(es)?\s*$/i.test(answer ?? '');
    }
    if (!check) {
      if (!result.lanesError) {
        write(
          fresh
            ? `ready: \`${COMMAND}\` opens the UI; \`${COMMAND} check\` tests your tools any time\n`
            : `no test task run; \`${COMMAND} check\` runs one on each agent tool\n`,
        );
      }
      // With no check to do it, the runs a command that's gone left behind end here (FR-11.12).
      await withLedger(ctx, (ledger) => endLeftovers(ctx, ledger, 'init'), { snapshot: false });
      finish();
      return;
    }

    // The test tasks, so you see each tool working; with --json their lines stay off stdout.
    const quiet: Context = json
      ? { ...ctx, json: false, io: { ...ctx.io, stdout: () => undefined } }
      : { ...ctx, json: false };
    const results = await testLanes(quiet, { tools: on }, settings);
    shown.tests = results;
    const failed = results.some((one) => one.result === 'failed');
    write(
      results.length === 0
        ? 'test tasks: none could run\n'
        : `test tasks: ${verdictCounts(results)}${
            failed ? `; fix each as its line says, then run \`${COMMAND} check\`` : ''
          }\n`,
    );
    finish();
  },
};
