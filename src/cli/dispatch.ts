// Lazy CLI subcommand dispatch (P18 phase 1, R06 B1): loads only the single subcommand being
// run, so `antctl status`, `antctl assign`, `antctl --version` and worker-thread reads never pay
// to import all 46 command modules, Ink, React or Playwright. Top-level `--help`, a command's `--help`
// and unknown subcommands are answered by `bin.ts` from the build's help table (`help-table.ts`);
// with no table (running from `src/`) or for a call it doesn't cover they load `main.ts` here, so
// full grouped help and Commander's suggestions stay unchanged.
import { appVersion } from '../app.js';
import { EXIT, type ExitCode } from '../errors.js';
import type { CommandSpec, Io } from './context.js';
import { namesNoCommand, processIo, runMain } from './run.js';

type CommandLoader = () => Promise<CommandSpec>;

/** Every subcommand by name, the same ones as `COMMANDS` in `main.ts` (a test keeps them equal). */
export const LOADERS: Readonly<Record<string, CommandLoader>> = {
  init: () => import('./init.js').then((m) => m.initCommand),
  doctor: () => import('./doctor.js').then((m) => m.doctorCommand),
  ledger: () => import('./ledger.js').then((m) => m.ledgerCommand),
  history: () => import('./history.js').then((m) => m.historyCommand),
  mods: () => import('./mods.js').then((m) => m.modsCommand),
  status: () => import('./status.js').then((m) => m.statusCommand),
  checkup: () => import('./checkup.js').then((m) => m.checkupCommand),
  outputs: () => import('./outputs.js').then((m) => m.outputsCommand),
  lane: () => import('./lane.js').then((m) => m.laneCommand),
  report: () => import('./report.js').then((m) => m.reportCommand),
  check: () => import('./check.js').then((m) => m.checkCommand),
  project: () => import('./project.js').then((m) => m.projectCommand),
  ui: () => import('./ui.js').then((m) => m.uiCommand),
  create: () => import('./create.js').then((m) => m.createCommand),
  person: () => import('./person.js').then((m) => m.personCommand),
  rule: () => import('./rule.js').then((m) => m.ruleCommand),
  process: () => import('./process.js').then((m) => m.processCommand),
  limit: () => import('./limit.js').then((m) => m.limitCommand),
  grant: () => import('./grant.js').then((m) => m.grantCommand),
  revoke: () => import('./grant.js').then((m) => m.revokeCommand),
  credential: () => import('./credential.js').then((m) => m.credentialCommand),
  browser: () => import('./browser.js').then((m) => m.browserCommand),
  retire: () => import('./retire.js').then((m) => m.retireCommand),
  handoff: () => import('./handoff.js').then((m) => m.handoffCommand),
  goal: () => import('./goal.js').then((m) => m.goalCommand),
  plan: () => import('./plan.js').then((m) => m.planCommand),
  assign: () => import('./assign.js').then((m) => m.assignCommand),
  task: () => import('./task.js').then((m) => m.taskCommand),
  wait: () => import('./wait.js').then((m) => m.waitCommand),
  message: () => import('./message.js').then((m) => m.messageCommand),
  inbox: () => import('./inbox.js').then((m) => m.inboxCommand),
  request: () => import('./request.js').then((m) => m.requestCommand),
  decide: () => import('./decide.js').then((m) => m.decideCommand),
  answer: () => import('./answer.js').then((m) => m.answerCommand),
  here: () => import('./here.js').then((m) => m.hereCommand),
  takeover: () => import('./here.js').then((m) => m.takeoverCommand),
  leave: () => import('./leave.js').then((m) => m.leaveCommand),
  join: () => import('./leave.js').then((m) => m.joinCommand),
  tree: () => import('./tree.js').then((m) => m.treeCommand),
  escalate: () => import('./escalate.js').then((m) => m.escalateCommand),
  daemon: () => import('./daemon.js').then((m) => m.daemonCommand),
  stop: () => import('./stop.js').then((m) => m.stopCommand),
  resume: () => import('./stop.js').then((m) => m.resumeCommand),
  pause: () => import('./pause.js').then((m) => m.pauseCommand),
  ask: () => import('./ask.js').then((m) => m.askCommand),
  later: () => import('./later.js').then((m) => m.laterCommand),
  on: () => import('./on.js').then((m) => m.onCommand),
  sleep: () => import('./on.js').then((m) => m.sleepCommand),
  off: () => import('./on.js').then((m) => m.offCommand),
  fire: () => import('./fire.js').then((m) => m.fireCommand),
  watch: () => import('./watch.js').then((m) => m.watchCommand),
  helpers: () => import('./helpers.js').then((m) => m.helpersCommand),
  diff: () => import('./diff.js').then((m) => m.diffCommand),
  'second-opinion': () => import('./second-opinion.js').then((m) => m.secondOpinionCommand),
  merge: () => import('./merge.js').then((m) => m.mergeCommand),
  undo: () => import('./undo.js').then((m) => m.undoCommand),
  worktree: () => import('./worktree.js').then((m) => m.worktreeCommand),
  knowledge: () => import('./knowledge.js').then((m) => m.knowledgeCommand),
  lesson: () => import('./lesson.js').then((m) => m.lessonCommand),
  review: () => import('./review.js').then((m) => m.reviewCommand),
  rate: () => import('./rate.js').then((m) => m.rateCommand),
  stats: () => import('./stats.js').then((m) => m.statsCommand),
  analyze: () => import('./analyze.js').then((m) => m.analyzeCommand),
  sync: () => import('./sync.js').then((m) => m.syncCommand),
  flow: () => import('./flow.js').then((m) => m.flowCommand),
  guide: () => import('./guide.js').then((m) => m.guideCommand),
  fleet: () => import('./fleet.js').then((m) => m.fleetCommand),
  setup: () => import('./setup-own.js').then((m) => m.setupCommand),
  setups: () => import('./setups.js').then((m) => m.setupsCommand),
  update: () => import('./update.js').then((m) => m.updateCommand),
};

/** One command's spec, loading only its module (the daemon's reads, P25); undefined for none. */
export async function loadCommand(name: string): Promise<CommandSpec | undefined> {
  return LOADERS[name]?.();
}

/** The first positional token in `argv` (skipping global options), or undefined. */
function firstCommand(argv: readonly string[]): string | undefined {
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--') return undefined;
    if (arg === '--safe' || arg === '--json' || arg === '--debug' || arg.startsWith('--colony=')) {
      continue;
    }
    if (arg === '--colony') {
      at++;
      continue;
    }
    if (arg.startsWith('-')) return undefined;
    return arg;
  }
  return undefined;
}

/** True when `argv` asks only for the top-level version (`-V` / `--version`). */
function asksVersion(argv: readonly string[]): boolean {
  let sawVersion = false;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '-V' || arg === '--version') {
      sawVersion = true;
      continue;
    }
    if (arg === '--safe' || arg === '--json' || arg === '--debug' || arg.startsWith('--colony=')) {
      continue;
    }
    if (arg === '--colony') {
      at++;
      continue;
    }
    return false;
  }
  return sawVersion;
}

/** Runs one `antctl` call while importing only the subcommand it needs. */
export async function dispatchMain(argv: string[], io: Io = processIo()): Promise<ExitCode> {
  if (asksVersion(argv)) {
    io.stdout(`${appVersion()}\n`);
    return EXIT.ok;
  }
  if (io.isTerminal === true && namesNoCommand(argv)) {
    const spec = await LOADERS.ui!();
    return runMain(argv, io, [spec], LOADERS.init);
  }
  const name = firstCommand(argv);
  const loader = name !== undefined ? LOADERS[name] : undefined;
  if (loader) {
    const spec = await loader();
    return runMain(argv, io, [spec], LOADERS.init);
  }
  // Top-level `--help`, no subcommand outside a terminal, or an unknown command: load all specs.
  const { main } = await import('./main.js');
  return main(argv, io);
}
