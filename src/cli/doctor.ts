import { existsSync } from 'node:fs';
import { fallbackFindings } from '../lanes/fallback-check.js';
import path from 'node:path';
import { detectTools, type ToolReport } from '../adapters/detect.js';
import { coreCaller } from './caller.js';
import { runDoctor, findingLine, type Finding } from '../doctor/doctor.js';
import { checkClashes, checkExamples } from '../doctor/examples.js';
import { checkCredentials, type CredentialCheckDeps } from '../doctor/credentials.js';
import { checkRuntime } from '../doctor/runtime.js';
import { checkTerminals } from '../doctor/terminals.js';
import { checkGit, realGitDeps } from '../doctor/git.js';
import { checkBrowser } from '../doctor/browser.js';
import { checkStores } from '../doctor/stores.js';
import { checkPlans } from '../doctor/plans.js';
import { checkTriggers } from '../doctor/triggers.js';
import { checkKnowledge } from '../doctor/knowledge.js';
import { checkCopies, checkSettings } from '../doctor/settings.js';
import {
  openCredentialStore,
  type CredentialRequest,
  type CredentialStore,
} from '../credentials/store.js';
import { knownCredentials } from '../credentials/values.js';
import { AppError } from '../errors.js';
import { homeIsSetUp, ledgerFile } from '../home/home.js';
import { countsText, upkeepLanes } from '../lanes/upkeep.js';
import { laneName } from '../lanes/apply.js';
import { openLedger } from '../ledger/ledger.js';
import { LedgerGuard } from '../mods/guard.js';
import { PartsLoader } from '../mods/loader.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { loadSettings, type Settings } from '../settings/settings.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { redactionNotices } from './open.js';

/** Models named in a tool's line before the rest are counted. */
const MODELS_SHOWN = 6;

const DAY_MS = 24 * 60 * 60_000;

/**
 * Asks every adapter about its agent tool, through a short-lived modification host (ADR-0010).
 * With `guarded` (your colony is set up and its ledger usable), the adapters from your colony are
 * checked against file history first (FR-04.21).
 */
export async function detectAgentTools(
  ctx: Context,
  settings: Settings,
  guarded = false,
): Promise<ToolReport[]> {
  const detect = (loader: PartsLoader): Promise<ToolReport[]> =>
    withHost(
      ctx,
      (host) =>
        detectTools(loader, {
          host,
          env: ctx.io.env,
          baseEnvironment: settings.runs.baseEnvironment,
          // Each tool's history source for the folder doctor runs in, over a first sync's window
          // (FR-08.26): counts only.
          historyFolder: path.resolve(ctx.io.cwd),
          historyFrom: new Date(Date.now() - settings.sync.firstDays * DAY_MS),
        }),
      settings,
    );
  if (!guarded || ctx.safe) return detect(new PartsLoader({ home: ctx.home.dir, safe: ctx.safe }));
  const ledger = await openLedger(ledgerFile(ctx.home.dir), {
    caller: coreCaller(),
    inspect: true,
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
  });
  try {
    // An older ledger can't say who changed a file yet: the next command that opens it migrates it.
    const guard =
      ledger.schema.version < ledger.schema.latest
        ? undefined
        : new LedgerGuard(ledger, ctx.home.dir);
    return await detect(
      new PartsLoader({ home: ctx.home.dir, safe: ctx.safe, ...(guard ? { guard } : {}) }),
    );
  } finally {
    await ledger.close();
  }
}

function modelList(report: ToolReport): string {
  const names = report.models.map((model) => laneName(report.tool, model.model));
  const shown = names.slice(0, MODELS_SHOWN).join(', ');
  return names.length > MODELS_SHOWN ? `${shown} and ${names.length - MODELS_SHOWN} more` : shown;
}

/** One line per agent tool (FR-15.09, FR-15.11), plus one when none is ready. */
export function toolFindings(
  reports: readonly ToolReport[],
  builtIn: ReadonlySet<string> = new Set(),
): Finding[] {
  // A tool that isn't installed is a note while another one is ready: it's optional (P30 point 4).
  const anyReady = reports.some((report) => report.status === 'ready');
  const findings = reports.map((report): Finding => {
    const name = report.version ? `${report.label} ${report.version}` : report.label;
    const base = { check: 'agent-tool' as const, tool: report.tool };
    switch (report.status) {
      case 'ready': {
        const skipped = report.skipped
          ? `; ${report.skipped.count} more aren't lanes: ${report.skipped.note}`
          : '';
        return {
          ...base,
          level: 'ok',
          message: `${name}: ${report.loginUnchecked ? `found, login not checked (\`${COMMAND} check --tool ${report.tool}\` tries it)` : 'ready'}, ${report.models.length} model(s): ${modelList(report)}${skipped}`,
        };
      }
      case 'not-installed':
      case 'not-logged-in':
        return {
          ...base,
          level: report.status === 'not-installed' && anyReady ? 'note' : 'warning',
          message: `${name}: ${report.status === 'not-installed' ? 'not installed' : 'not logged in'}`,
          ...(report.fix ? { fix: report.fix } : {}),
        };
      case 'error':
        if (report.lacks) {
          return {
            ...base,
            level: 'problem',
            message: `the ${report.tool} adapter (${report.source}) lacks ${report.lacks.join(', ')}, which every adapter needs`,
            ...(report.fix ? { fix: report.fix } : {}),
          };
        }
        return {
          ...base,
          level: 'problem',
          message: `the ${report.tool} adapter (${report.source}) failed: ${report.message ?? 'no reason given'}`,
          fix:
            report.source === 'built-in'
              ? `this is a bug in the built-in adapter; \`${COMMAND} mods\` shows where each part comes from`
              : builtIn.has(report.tool)
                ? `fix it, or remove it to use the built-in one; \`${COMMAND} --safe doctor\` uses only built-in parts`
                : `fix it; \`${COMMAND} check --tool ${report.tool}\` goes through it step by step`,
        };
    }
  });
  // A model list that didn't answer (R05 m4): said plainly, so no lane goes missing unsaid.
  for (const report of reports) {
    if (report.status !== 'ready' || report.partial === undefined) continue;
    findings.push({
      check: 'agent-tool',
      tool: report.tool,
      level: 'warning',
      message: `${report.label}: ${report.partial}`,
      fix: `run \`${COMMAND} init\` again later to add the rest; nothing you have is removed`,
    });
  }
  for (const report of reports) {
    if (report.status !== 'ready' || !report.loadsInstructionFiles) continue;
    findings.push({
      check: 'agent-tool',
      tool: report.tool,
      level: 'note',
      message: `${report.label} loads a repo's ${report.loadsInstructionFiles.join(' and ')} itself, and no setting turns that off: its runs get those files' text twice, once from ${PRODUCT_NAME} as project content`,
      fix: "nothing to do: it's the same text, only sent twice",
    });
  }
  // What an adapter of your own leaves out, and what its tool can't do without it.
  for (const report of reports) {
    if (report.status !== 'ready' || report.source === 'built-in') continue;
    if (!report.without?.length) continue;
    findings.push({
      check: 'agent-tool',
      tool: report.tool,
      level: 'info',
      message: `${report.label} works without some optional functions of its adapter: ${report.without.map((one) => `${one.means} (${one.fn})`).join('; ')}`,
    });
  }
  // What each ready tool's adapter can turn on, and web tools it can't turn off (P08 point 0.4).
  for (const report of reports) {
    if (report.status !== 'ready' || !report.supports) continue;
    findings.push({
      check: 'agent-tool',
      tool: report.tool,
      level: 'ok',
      message: `${report.label} can turn on: ${report.supports.join(', ') || 'nothing'}`,
    });
    if (report.webAlwaysOn) {
      findings.push({
        check: 'agent-tool',
        tool: report.tool,
        level: 'note',
        message: `${report.label}'s own web tools can't be turned off: every run on its lanes counts as having read outside content (origin external)`,
        fix: 'nothing to do; give it work that may read the web, or use another tool for work that must not',
      });
    }
  }
  // Taking a terminal over by hand (P07 point 0.9): the ready tools whose adapter has no way to.
  const noTakeOver = reports.filter((report) => report.status === 'ready' && report.noTakeOver);
  if (noTakeOver.length > 0) {
    const named = noTakeOver.map((report) => `${report.label} (${report.noTakeOver})`);
    findings.push({
      check: 'agent-tool',
      level: 'note',
      message: `\`take\` in a terminal only stops the runs of ${named.join(', ')}`,
      fix: 'it matters only for taking a terminal over by hand: the adapter needs an interactiveCommand',
    });
  }
  if (!reports.some((report) => report.status === 'ready')) {
    findings.push({
      check: 'agent-tool',
      level: 'warning',
      message: 'no agent tool is ready, so no lane can get work',
      fix: 'install or log in to one as its line says, then run doctor again',
    });
  }
  return findings;
}

/**
 * Each tool's history source (FR-08.26): where it is and how many of this folder's sessions it
 * holds in a first sync's window, or that it has none. Nothing to fix but an adapter that failed.
 */
export function historyFindings(reports: readonly ToolReport[], firstDays: number): Finding[] {
  const findings: Finding[] = [];
  for (const report of reports) {
    const history = report.history;
    if (!history) continue;
    const base = { check: 'tool-history' as const, tool: report.tool };
    const name = `${report.label} history`;
    switch (history.state) {
      case 'found': {
        const files =
          history.files > 0 ? `, ${history.files} of its own memory or instruction file(s)` : '';
        const unreadable =
          history.unreadable > 0 ? `; ${history.unreadable} session file(s) couldn't be read` : '';
        findings.push({
          ...base,
          level: history.unreadable > 0 ? 'warning' : 'ok',
          message: `${name}: ${history.roots.join(', ')}; ${history.sessions} session(s) of this folder in the last ${firstDays} days${files}${unreadable}`,
          ...(history.unreadable > 0
            ? {
                fix: "the tool may have changed how it keeps sessions: its adapter's parseSession needs a fix",
              }
            : {}),
        });
        break;
      }
      case 'not-found':
        findings.push({ ...base, level: 'ok', message: `${name}: none on this machine` });
        break;
      case 'none':
        findings.push({
          ...base,
          level: 'ok',
          message: `${name}: none (${history.note ?? 'no history source'}); a sync reads the other tools'`,
        });
        break;
      case 'error':
        findings.push({
          ...base,
          level: 'warning',
          message: `${name}: the ${report.tool} adapter's history source failed: ${history.note ?? 'no reason given'}`,
          fix: "a sync reads the other tools' history; the adapter needs a fix",
        });
        break;
    }
  }
  return findings;
}

/**
 * Adds lanes for new models, fills in unconfirmed lanes and sets each lane `ready` or `disabled`
 * (FR-08.07, FR-15.09, FR-15.10). The only changes doctor makes (FR-15.13); written as the harness
 * itself.
 */
async function laneFindings(
  ctx: Context,
  reports: readonly ToolReport[],
  settings: Settings,
): Promise<Finding[]> {
  const ledger = await openLedger(ledgerFile(ctx.home.dir), {
    caller: coreCaller(),
    inspect: true,
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
  });
  try {
    if (ledger.schema.version < ledger.schema.latest) {
      return [
        {
          check: 'lanes',
          level: 'warning',
          message: "lane states weren't updated: the ledger's schema is older than this app's",
          fix: `run any command that opens the ledger, e.g. \`${COMMAND} ledger\`, then doctor again`,
        },
      ];
    }
    const upkeep = await upkeepLanes(ledger, ctx.home.dir, reports);
    for (const line of redactionNotices(upkeep.recorded)) ctx.io.stderr(`${line}\n`);
    // A window the adapter gives another pool than lanes.toml has it under is put right.
    if (ledger.verifiedCaller.kind === 'core') {
      for (const report of reports) {
        const windows = report.pools.flatMap((pool) =>
          pool.windows.map((window) => ({ name: window.name, pool: pool.name })),
        );
        if (report.pools.length < 2) continue;
        const { repairWindows } = await import('../quota/own-windows.js');
        for (const one of await repairWindows(
          { ledger, home: ctx.home.dir },
          report.tool,
          windows,
        )) {
          ctx.io.stderr(
            `took ${one.windows.join(', ')} out of pool ${one.pool}: they are another plan's\n`,
          );
        }
      }
    }
    if (upkeep.error) {
      return [
        {
          check: 'lanes',
          level: 'problem',
          message: `${upkeep.error.message}; lane states weren't updated`,
          ...(upkeep.error.fix ? { fix: upkeep.error.fix } : {}),
        },
      ];
    }
    const findings: Finding[] = [];
    // Models a ready tool gained since its lanes were written (FR-08.07), one line per tool.
    for (const label of new Set(upkeep.added.map((lane) => lane.label))) {
      const added = upkeep.added.filter((lane) => lane.label === label);
      findings.push({
        check: 'lanes',
        level: 'ok',
        message: `added ${added.length} model(s) to ${label}: ${added.map((lane) => lane.name).join(', ')} (\`${COMMAND} status --lanes\` lists them)`,
      });
    }
    if (upkeep.filled.length > 0) {
      findings.push({
        check: 'lanes',
        level: 'ok',
        message: `filled in ${upkeep.filled.length} unconfirmed lane(s) from their adapter's model table: ${upkeep.filled.join(', ')}`,
      });
    }
    if (upkeep.busy) {
      findings.push({
        check: 'lanes',
        level: 'warning',
        message:
          "unconfirmed lanes weren't filled in and new models weren't added: another process is recording file history",
        fix: 'run doctor again in a moment',
      });
    }
    const total = Object.values(upkeep.counts).reduce((sum, n) => sum + n, 0);
    findings.push(
      total === 0
        ? {
            check: 'lanes',
            level: 'warning',
            message: 'no lanes in lanes.toml',
            fix: `run \`${COMMAND} init\` to add a lane for each model of each ready agent tool`,
          }
        : {
            check: 'lanes',
            level: 'ok',
            message: `lanes: ${countsText(upkeep.counts)}${
              upkeep.changed.length > 0 ? ` (${upkeep.changed.length} changed now)` : ''
            }`,
          },
    );
    findings.push(...(await checkPlans(ledger, ctx.home.dir)));
    findings.push(...(await checkTriggers(ledger)));
    return findings;
  } finally {
    await ledger.close();
  }
}

/**
 * Knowledge files whose header doesn't parse, and start-up contexts past the soft limit (P09
 * points 0.8 and 0.11). Read only.
 */
async function knowledgeFindings(ctx: Context, settings: Settings): Promise<Finding[]> {
  const ledger = await openLedger(ledgerFile(ctx.home.dir), {
    caller: coreCaller(),
    inspect: true,
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
  });
  try {
    if (ledger.schema.version < ledger.schema.latest) return [];
    return [
      ...(await checkCopies(ledger, ctx.home.dir)),
      ...(await checkKnowledge(ledger, ctx.home.dir, settings.context)),
    ];
  } finally {
    await ledger.close();
  }
}

/** The credentials check's store and known names, for macOS's one read of each (ADR-0012 §1). */
async function credentialDeps(ctx: Context): Promise<CredentialCheckDeps> {
  if (process.platform !== 'darwin' || !homeIsSetUp(ctx.home.dir)) return {};
  const store = (): Promise<CredentialStore> =>
    ctx.io.credentialStore?.() ?? openCredentialStore(ctx.io.env);
  const known = async (): Promise<CredentialRequest[]> => {
    const ledger = await openLedger(ledgerFile(ctx.home.dir), {
      caller: coreCaller(),
      inspect: true,
    });
    try {
      return await knownCredentials(ledger, ctx.home.dir);
    } finally {
      await ledger.close();
    }
  };
  return { store, known };
}

export interface DoctorRun {
  findings: Finding[];
  reports: ToolReport[];
  settings: Settings;
}

export interface DoctorOptions {
  /** For `init` step 1: a colony that isn't there yet is no problem, and no lane is checked. */
  forInit?: boolean;
  /** Called as the slow agent-tool step starts, for a progress line. */
  onTools?: (machine: readonly Finding[]) => void;
}

/** Runs the checks and returns them, printing nothing (`init` prints its own short lines). */
export async function doctorChecks(ctx: Context, options: DoctorOptions = {}): Promise<DoctorRun> {
  const { settings, error } = await loadSettings(ctx.home.dir);
  const findings = await runDoctor({
    home: ctx.home.dir,
    env: ctx.io.env,
    homedir: ctx.io.homedir,
    forInit: options.forInit ?? false,
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
    fullLogDays: settings.logs.fullLogDays,
    updateCheck: settings.updateCheck,
  });
  if (error) {
    findings.push({
      check: 'settings',
      level: 'problem',
      message: `${error.message}; the defaults are used until it's fixed`,
      ...(error.fix ? { fix: error.fix } : {}),
    });
  }
  // Settings nothing reads, e.g. a misspelled one (P58).
  findings.push(...(await checkSettings(ctx.home.dir)));
  // Which runtime runs start in now (P07 point 0.12).
  findings.push(...(await checkRuntime(settings.runtime, ctx.io.env)));
  // Whether the daemon can keep live terminals here (ADR-0032 point 4).
  findings.push(...(await checkTerminals(ctx.io.terminalKit)));
  // Which credentials store this machine uses, and what can stop it (P08 point 0.6, FR-07.13).
  findings.push(...(await checkCredentials(ctx.io.env, await credentialDeps(ctx))));
  // A shared store on another drive from work/ (P08 point 0.9, FR-06.06).
  if (homeIsSetUp(ctx.home.dir)) findings.push(...checkStores(ctx.home.dir));
  // The pinned browser, and that agents share your OS user (P08 point 0.15, ADR-0016).
  findings.push(...(await checkBrowser(ctx.io.browser)));
  // git for worktrees, and long paths on Windows (P08 point 0.8, ADR-0013 §4).
  findings.push(
    ...(await checkGit(ctx.io.gitChecks ?? realGitDeps(ctx.io.env, settings.runs.baseEnvironment))),
  );
  const ledgerUsable = findings.some((f) => f.check === 'ledger' && f.level !== 'problem');
  options.onTools?.(findings);
  const reports = await detectAgentTools(
    ctx,
    settings,
    ledgerUsable && homeIsSetUp(ctx.home.dir) && existsSync(ledgerFile(ctx.home.dir)),
  );
  const builtIn = await new PartsLoader({ home: ctx.home.dir, safe: true }).effective('adapter');
  findings.push(...toolFindings(reports, new Set(builtIn.keys())));
  findings.push(...historyFindings(reports, settings.sync.firstDays));
  // The app's examples that don't load, and parts copied from two examples that clash (FR-16.07).
  findings.push(...(await checkExamples(ctx.io.examplesDir)));
  if (homeIsSetUp(ctx.home.dir)) findings.push(...(await checkClashes(ctx.home.dir)));
  if (!options.forInit && ledgerUsable && homeIsSetUp(ctx.home.dir)) {
    findings.push(...(await laneFindings(ctx, reports, settings)));
    findings.push(...(await fallbackFindings(ctx.home.dir, settings)));
    findings.push(...(await knowledgeFindings(ctx, settings)));
  }
  return { findings, reports, settings };
}

/** What of the checks is for you to do something about: the rest is behind `--verbose`. */
const waitsForYou = (finding: Finding): boolean =>
  finding.level === 'problem' ||
  finding.level === 'warning' ||
  // A newer version, which only you can install, and a built-in trigger that keeps failing: nothing else says so.
  (finding.level === 'info' && ['version', 'git'].includes(finding.check));

/** Runs the checks and prints one line each, or the list as JSON with `--json`. */
export async function printDoctor(ctx: Context, verbose = false): Promise<DoctorRun> {
  const run = await doctorChecks(ctx);
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(run.findings, null, 2)}\n`);
  } else {
    const shown = verbose ? run.findings : run.findings.filter(waitsForYou);
    ctx.io.stdout(shown.map((finding) => `${findingLine(finding)}\n`).join(''));
    if (verbose) {
      ctx.io.stdout(`to use only cheap models: \`${COMMAND} lane cap all cheap\`\n`);
    } else {
      const all = `${run.findings.length} checks`;
      const well = !run.findings.some((one) => one.level === 'problem' || one.level === 'warning');
      ctx.io.stdout(
        `${well ? `all well: ${all}` : `${all}, the rest are fine`} (\`${COMMAND} doctor --verbose\` shows every one)\n`,
      );
    }
  }
  return run;
}

function count(findings: Finding[], level: Finding['level']): number {
  return findings.filter((finding) => finding.level === level).length;
}

// `antctl doctor` (P01 phase 8, P03 phase 6; FR-15.09–FR-15.13): checks the runtime, your colony,
// the ledger and the agent tools. The only thing it changes is lanes: each lane's state, and
// unconfirmed lanes its adapter's table now knows.
export const doctorCommand: CommandSpec = {
  name: 'doctor',
  summary: `check this machine and your agent tools (sets up your folder first if it's new)`,
  needsHome: false,
  configure(command) {
    command.option('--verbose', 'show every check, not only what there is to do something about');
  },
  async run(ctx, _args, options) {
    // A fresh default folder is set up as any first command does, then checked (P30 point 4).
    if (!homeIsSetUp(ctx.home.dir) && ctx.home.source === 'default') {
      const { initCommand } = await import('./init.js');
      const { setUpQuietly } = await import('./run.js');
      await setUpQuietly(ctx, initCommand);
    }
    const { findings } = await printDoctor(ctx, options.verbose === true);
    const problems = count(findings, 'problem');
    if (problems > 0) {
      throw new AppError(`doctor found ${problems} problem(s)`, {
        fix: 'fix each as its line says, then run doctor again',
      });
    }
  },
};
