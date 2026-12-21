// `antctl plan <goal> --file <plan.toml> [--why "…"]` (FR-09.02, ADR-0022 point 9; P06 point
// 0.3): writes a new version of a goal's plan, by its planner or you; `--file -` reads the plan
// from stdin. Each new task gets the assignment checks at once (P06 point 0.5), and a refusal
// names every bad entry (exit 3, recorded).
import { setupPath } from '../files/setup-path.js';
import { loadAgents } from '../agents/load.js';
import { UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { writePlan } from '../goals/plan.js';
import { COMMAND } from '../name.js';
import { taskHints } from '../scorecard/scorecard.js';
import { loadEnv } from './agents-status.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

async function run(
  ctx: Context,
  goalText: string,
  options: { file?: string; why?: string },
): Promise<void> {
  if (options.file === undefined) {
    throw new UsageError('give the plan', {
      fix: `\`${COMMAND} plan <goal> --file <plan.toml>\`, or \`--file -\` for stdin`,
    });
  }
  let content: string;
  let file: string;
  if (options.file === '-') {
    if (!ctx.io.readAll) throw new UsageError("this command can't read stdin here");
    content = await ctx.io.readAll();
    file = 'stdin';
  } else {
    file = setupPath(ctx, options.file, `${COMMAND} plan <goal> --file`);
    content = await readTextFile(file);
  }
  const settings = await ctx.settings();
  const planned = await withLedger(
    ctx,
    async (ledger) => {
      const goal = (await ledger.goal(await resolveId(ledger, 'goal', goalText)))!;
      const env = await loadEnv(ctx, ledger);
      const written = await writePlan(
        {
          ledger,
          home: ctx.home.dir,
          lanes: env.lanes,
          agents: await loadAgents(env),
          loader: env.loader,
          settings,
        },
        goal,
        content,
        file,
        options.why,
      );
      // The scorecard's effort hint beside each new task (P10 point 0.11).
      const added = [];
      for (const key of written.version.added) {
        const task = await ledger.task(written.version.tasks[key]!);
        if (task) added.push(task);
      }
      return { ...written, hints: await taskHints(ledger, added, env.lanes, settings) };
    },
    { record: true, poke: true },
  );
  const { version } = planned;
  for (const note of planned.notes) ctx.io.stderr(`note: ${note}\n`);
  const lines = [
    `plan version ${version.version} of goal ${shortId(version.goal)}`,
    ...(version.added.length > 0
      ? [
          `  added ${version.added.map((key) => `${key} (${shortId(version.tasks[key]!)})`).join(', ')}`,
        ]
      : []),
    ...(version.dropped.length > 0 ? [`  dropped ${version.dropped.join(', ')}`] : []),
    ...(planned.kept.length > 0 ? [`  kept ${planned.kept.join(', ')}`] : []),
    ...planned.hints.map((hint) => `  hint: ${hint}`),
  ];
  ctx.io.stdout(
    ctx.json ? `${JSON.stringify(version, null, 2)}\n` : lines.map((line) => `${line}\n`).join(''),
  );
}

export const planCommand: CommandSpec = {
  name: 'plan',
  summary: "write or change a goal's plan, creating its tasks (its planner's or yours)",
  needsHome: true,
  configure(command) {
    command
      .argument('<goal>', "the goal's id (6 or more of its last characters)")
      .option('--file <plan.toml>', 'the plan: [[task]] entries; - reads it from stdin')
      .option('--why <text>', 'why this version, recorded with it');
  },
  async run(ctx, args, options) {
    await run(ctx, String(args[0]), options as { file?: string; why?: string });
  },
};
