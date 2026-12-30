// `antctl ask "<question>"` (P55 B): one question to one model of each vendor at once, each able to
// read and nothing else, and their answers one after another with their tokens. Your session compares
// them, or a model does with `--judge`. One that doesn't answer in time holds nothing up.
import { daemonAlive } from '../daemon/alive.js';
import { AppError, EXIT, QuietExit, UsageError } from '../errors.js';
import { assignTask, type AssignDeps } from '../goals/assign.js';
import { assignmentProblems } from '../goals/assignment.js';
import { isCapped } from '../lanes/caps.js';
import { isEffort, EFFORTS, type Effort } from '../lanes/effort.js';
import { resolveLane } from '../lanes/resolve.js';
import { TIER_RANK, readPickFacts } from '../lanes/pick.js';
import type { Ledger } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import { tokensPhrase, usageTokens } from '../scorecard/tokens.js';
import { familyName } from '../setup/words.js';
import { assignDeps, oneOffProject } from './assign.js';
import type { CommandSpec, Context } from './context.js';
import { startHelperFor } from './helper.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { callingSession } from './session.js';

interface AskOptions {
  lanes?: string;
  judge?: string;
  project?: string;
  effort?: string;
  timeout?: string;
}

/** One model asked, and what came back. */
export interface Answer {
  lane: string;
  model: string;
  task: string;
  /** None while it hasn't answered. */
  text: string | null;
  /** Why there is none. */
  why: string | null;
  tokens: number;
}

const LOOK_MS = 1_000;

const DONE_WHEN =
  'You answered the question in full, in your own words, in this reply, above the report block. Say what you are not sure of. Change nothing.';

/** The answer in a reply: what stands before its report block. */
export function answerText(reply: string): string {
  const at = reply.search(/^[\s>*`#-]*STATUS\b/im);
  return (at < 0 ? reply : reply.slice(0, at)).replace(/\n*(```\w*|---)?\s*$/, '').trim();
}

/** The models asked: those named, else the cheapest ready one of each vendor; and who is left out. */
export async function modelsToAsk(
  ledger: Ledger,
  assign: AssignDeps,
  options: { named: readonly string[] | undefined; project: string | null; effort: Effort },
): Promise<{ lanes: string[]; left: { vendor: string; why: string }[] }> {
  const facts = await readPickFacts(ledger, assign.home);
  const problem = async (lane: string): Promise<string | undefined> =>
    (
      await assignmentProblems(assign, {
        assigner: ledger.callerRef() ?? 'you',
        chain: [],
        links: [],
        owner: `bare:${lane}`,
        lane,
        effort: options.effort,
        project: options.project,
      })
    )[0]?.why;
  if (options.named) return { lanes: [...options.named], left: [] };
  const lanes: string[] = [];
  const left: { vendor: string; why: string }[] = [];
  const all = Object.entries(facts.lanes.lanes);
  for (const vendor of new Set(all.map(([, lane]) => lane.vendor))) {
    const open = all
      .filter(([name, lane]) => lane.vendor === vendor && !isCapped(facts.lanes, name))
      .filter(([name, lane]) => {
        const pool = facts.pools.get(lane.pool)?.state;
        return facts.states.get(name)?.state === 'ready' && pool !== 'out';
      })
      .sort(
        ([, a], [, b]) =>
          (TIER_RANK[a.tier] < 0 ? 9 : TIER_RANK[a.tier]) -
          (TIER_RANK[b.tier] < 0 ? 9 : TIER_RANK[b.tier]),
      );
    let why = 'none ready';
    let found: string | undefined;
    for (const [name] of open) {
      const no = await problem(name);
      if (no === undefined) {
        found = name;
        break;
      }
      why = no;
    }
    if (found === undefined) left.push({ vendor, why });
    else lanes.push(found);
  }
  return { lanes, left };
}

/** Asks `lanes` the same, waits until each answered or `until`, and reads what came. */
async function askThem(
  ctx: Context,
  lanes: readonly string[],
  text: string,
  options: { project: string | null; effort: Effort; until: number },
): Promise<Answer[]> {
  const { asked, running } = await withLedger(
    ctx,
    async (ledger) => {
      const assign = await assignDeps(ctx, ledger);
      const noted = await callingSession(ctx, ledger, { join: true });
      const made: { lane: string; task: string }[] = [];
      for (const lane of lanes) {
        const task = await assignTask(assign, {
          to: { bare: true },
          lane,
          oneOff: { project: options.project },
          ...(noted ? { session: noted.session.id } : {}),
          effort: options.effort,
          kind: 'ask',
          tools: 'read',
          brief: { task: text, done_when: DONE_WHEN },
        });
        made.push({ lane, task: task.id });
      }
      return { asked: made, running: (await daemonAlive(ctx.home.dir, ledger)).alive };
    },
    { record: true, poke: true },
  );
  await startHelperFor(ctx, { running, work: true });
  for (;;) {
    const answers = await withReadLedger(ctx, (ledger) =>
      Promise.all(asked.map((one) => answerOf(ledger, one))),
    );
    if (answers.every((one) => one.text !== null || one.why !== null)) return answers;
    if (Date.now() >= options.until) {
      return answers.map((one) =>
        one.text !== null || one.why !== null
          ? one
          : {
              ...one,
              why: `no answer in time; \`${COMMAND} wait ${shortId(one.task)}\` goes on waiting for it`,
            },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
  }
}

async function answerOf(ledger: Ledger, one: { lane: string; task: string }): Promise<Answer> {
  const task = await ledger.task(one.task);
  const runs = await ledger.runs(one.task);
  const last = runs.at(-1);
  const usage = await Promise.all(runs.map((run) => ledger.usage(run.id)));
  const lane = last?.lane ?? one.lane;
  const answer: Answer = {
    lane,
    model: familyName(lane),
    task: one.task,
    text: null,
    why: null,
    tokens: usageTokens(usage.filter((row) => row !== undefined)),
  };
  if (!task || last?.state === 'running') return answer;
  // Whatever its report says, `blocked` too, it has said what it had to say.
  const ended =
    last?.endReason === 'report' || isFinalTask(task.state) || task.state === 'awaiting-assigner';
  if (ended) {
    const said = last ? answerText((await ledger.replyOf(last.id)) ?? '') : '';
    const report = last ? await ledger.report(last.id) : undefined;
    const text = said !== '' ? said : (report?.summary ?? '');
    if (text !== '') return { ...answer, text };
    return { ...answer, why: `it gave no answer (${last?.endReason ?? task.state})` };
  }
  if (task.state === 'waiting-quota') return { ...answer, why: 'its plan is used up' };
  return answer;
}

/** The judge's question: what was asked and what each model said. */
function judgeText(question: string, answers: readonly Answer[]): string {
  return [
    'Several models were asked the same question. Compare their answers: say where they agree, where they differ and who is right there (look at the files when that settles it), then give your own answer.',
    '',
    `The question: ${question}`,
    ...answers
      .filter((one) => one.text !== null)
      .flatMap((one, at) => ['', `### Answer ${at + 1}, from ${one.model}`, '', one.text!]),
  ].join('\n');
}

const answerLines = (one: Answer): string[] => [
  '',
  `## ${one.model}${one.tokens > 0 ? ` (${tokensPhrase(one.tokens)})` : ''}`,
  '',
  one.text ?? `(${one.why})`,
];

/** The vendors not asked, by why. */
function notAsked(left: readonly { vendor: string; why: string }[]): string {
  const by = new Map<string, string[]>();
  for (const { vendor, why } of left) {
    const name = vendor === 'unknown' ? 'models of no known vendor' : vendor;
    by.set(why, [...(by.get(why) ?? []), name]);
  }
  return `Not asked: ${[...by].map(([why, names]) => `${names.join(', ')} (${why})`).join('; ')}`;
}

async function ask(ctx: Context, question: string, options: AskOptions): Promise<void> {
  if (question.trim() === '') throw new UsageError('say what to ask');
  if (options.effort !== undefined && !isEffort(options.effort)) {
    throw new UsageError(`"${options.effort}" isn't an effort`, {
      fix: `use one of ${EFFORTS.join(', ')}`,
    });
  }
  const settings = await ctx.settings();
  const { spanMs } = await import('./wait.js');
  const limit =
    options.timeout === undefined ? settings.ask.timeoutMs : spanMs(options.timeout, '--timeout');
  const effort = (options.effort as Effort | undefined) ?? settings.runs.effort;
  const picked = await withLedger(
    ctx,
    async (ledger) => {
      const assign = await assignDeps(ctx, ledger);
      const project = await oneOffProject(ctx, ledger, options.project);
      const named = options.lanes
        ?.split(',')
        .map((one) => one.trim())
        .filter((one) => one !== '')
        .map((one) => resolveLane(assign.lanes.lanes, one));
      const judge =
        options.judge === undefined ? undefined : resolveLane(assign.lanes.lanes, options.judge);
      return { project, judge, ...(await modelsToAsk(ledger, assign, { named, project, effort })) };
    },
    { record: true },
  );
  if (picked.lanes.length === 0) {
    throw new AppError(`no model can be asked. ${notAsked(picked.left)}`, {
      fix: `\`${COMMAND} status --lanes\` shows why`,
    });
  }
  if (!ctx.json) {
    ctx.io.stderr(`asking ${picked.lanes.map(familyName).join(', ')}…\n`);
  }
  const { project } = picked;
  const answers = await askThem(ctx, picked.lanes, question, {
    project,
    effort,
    until: Date.now() + limit,
  });
  const said = answers.filter((one) => one.text !== null);
  const judged =
    picked.judge === undefined || said.length === 0
      ? undefined
      : (
          await askThem(ctx, [picked.judge], judgeText(question, answers), {
            project,
            effort,
            until: Date.now() + limit,
          })
        )[0];
  if (ctx.json) {
    const out = { question, answers, leftOut: picked.left, judge: judged ?? null };
    ctx.io.stdout(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    const out = [
      ...answers.flatMap(answerLines),
      ...(picked.left.length > 0 ? ['', notAsked(picked.left)] : []),
      ...(judged ? ['', '# Compared by', ...answerLines(judged).slice(1)] : []),
      ...(judged === undefined && said.length > 1
        ? [
            '',
            'Compare them for the owner: where they agree, where they differ, and what you would do.',
          ]
        : []),
    ];
    ctx.io.stdout(`${out.join('\n').trimStart()}\n`);
  }
  if (said.length === 0) throw new QuietExit(EXIT.failed);
}

export const askCommand: CommandSpec = {
  name: 'ask',
  summary: 'ask one model of each vendor the same question, and print their answers',
  needsHome: true,
  configure(command) {
    command
      .argument('<question>', 'the question, in quotes')
      .option('--lanes <models>', 'the models to ask, separated by commas')
      .option('--judge <model>', 'a model that compares the answers')
      .option('--project <name>', 'the project it is about (the current folder’s by default)')
      .option('--effort <level>', `the effort (${EFFORTS.join(', ')})`)
      .option('--timeout <time>', 'print what came after this long (5m by default)')
      .addHelpText(
        'after',
        `\nThey can read the project's files and change nothing.\n\nExamples:\n  ${COMMAND} ask "is the login safe against replay?"\n  ${COMMAND} ask "which of these two designs?" --judge claude-code/opus`,
      );
  },
  async run(ctx, args, options) {
    await ask(ctx, String(args[0]), options as AskOptions);
  },
};
