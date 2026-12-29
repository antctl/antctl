// `antctl outputs [<task>|<goal>] [--type <t>]` (FR-12.18; P11 point 0.8 and phase 4): what
// tasks produced, and where each output is. Open to anyone; a run sees only what its lane's
// vendor may (ADR-0018).
import { AppError, UsageError } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import { visibleFor } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { LATEST_OUTPUTS, listOutputs, workOutputs, type ListedOutput } from '../outputs/outputs.js';
import { handedIn } from '../host-api/handed-in.js';
import { git, gitEnvOf } from '../worktrees/git.js';
import { relInRepo } from './task-result.js';
import type { CommandSpec, Context } from './context.js';
import { MIN_PREFIX, shortId } from './ids.js';
import { withReadLedger } from './read-ledger.js';

/** A task's or a goal's full id from the end of it given. */
export async function taskOrGoal(
  ledger: Ledger,
  text: string,
): Promise<{ task: string } | { goal: string }> {
  const end = text.trim().toLowerCase();
  if (end.length < MIN_PREFIX) {
    throw new UsageError(`give at least ${MIN_PREFIX} characters of a task's or goal's id`);
  }
  const tasks = await ledger.idsEndingWith('tasks', end);
  const goals = await ledger.idsEndingWith('goals', end);
  const all = [...tasks, ...goals];
  if (all.length === 0) {
    throw new AppError(`there's no task or goal ${text}`, {
      fix: `\`${COMMAND} status\` shows them`,
    });
  }
  if (all.length > 1) {
    throw new UsageError(`"${text}" ends more than one task or goal: ${all.join(', ')}`, {
      fix: 'give more of the id',
    });
  }
  return tasks.length === 1 ? { task: tasks[0]! } : { goal: goals[0]! };
}

/** One output as a line: type and value, task, run, origin, and where it is. */
function line(output: ListedOutput): string {
  const where =
    output.state === 'here'
      ? `at ${output.where}`
      : output.state === 'gone'
        ? output.type === 'file' || output.type === 'doc'
          ? `not in your folder yet; \`${COMMAND} outputs ${shortId(output.task)} ${relInRepo(output)}\` prints it`
          : `no longer on disk (was ${output.where})`
        : output.state === 'link'
          ? `link ${output.where}`
          : output.where
            ? `in ${output.where}`
            : '';
  const origin = output.origin === 'agent' ? '' : ` [${output.origin}]`;
  return `${output.type} ${output.value}  task ${shortId(output.task)} run ${shortId(output.run)}${origin}${where ? `  ${where}` : ''}`;
}

/**
 * `antctl outputs <task> <file>` (P30 point 1): the file's text from the commit the task handed in,
 * so a result is readable before it's merged and after its copy of the folder is removed. The
 * same reading as the console's `git-file::` paths (`src/console/files.ts`).
 */
async function printFile(ctx: Context, target: string, file: string): Promise<void> {
  const settings = await ctx.settings();
  const found = await withReadLedger(ctx, async (ledger) => {
    const which = await taskOrGoal(ledger, target);
    if (!('task' in which)) {
      throw new UsageError('a file is read from one task: give a task, not a goal', {
        fix: `\`${COMMAND} outputs ${target}\` lists the goal's outputs with their tasks`,
      });
    }
    const task = (await ledger.task(which.task))!;
    const visible = await visibleFor(ledger, ctx.home.dir);
    if (await visible.hide(task.project)) {
      throw new AppError(`task ${shortId(task.id)}'s files aren't visible to this caller`);
    }
    const handed = await handedIn(ledger, task.id);
    const repo = task.project ? (await ledger.project(task.project))?.path : undefined;
    return { task: task.id, commit: handed?.type === 'commit' ? handed.sha : undefined, repo };
  });
  const rel = file.replace(/\\/g, '/').replace(/^\.\//, '');
  const env = gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings });
  if (found.commit === undefined || found.repo === undefined || found.repo === null) {
    throw new AppError(`task ${shortId(found.task)} saved no commit to read ${rel} from`, {
      fix: `\`${COMMAND} outputs ${shortId(found.task)}\` lists what it made and where`,
    });
  }
  const ran = await git(env, found.repo, ['show', `${found.commit}:${rel}`]);
  if (ran.code !== 0) {
    const made = await git(env, found.repo, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      '--root',
      found.commit,
    ]);
    const names = made.code === 0 ? made.stdout.split(/\r?\n/).filter((one) => one !== '') : [];
    throw new AppError(`${rel} isn't in the commit task ${shortId(found.task)} saved`, {
      fix:
        names.length > 0
          ? `the task made ${names.join(', ')}; \`${COMMAND} outputs ${shortId(found.task)}\` lists them`
          : `\`${COMMAND} outputs ${shortId(found.task)}\` lists what it made`,
    });
  }
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify({ task: found.task, file: rel, commit: found.commit, text: ran.stdout })}\n`
      : ran.stdout.endsWith('\n')
        ? ran.stdout
        : `${ran.stdout}\n`,
  );
}

async function run(
  ctx: Context,
  target: string | undefined,
  type: string | undefined,
  file?: string,
): Promise<void> {
  if (file !== undefined) {
    if (target === undefined) throw new UsageError('give the task the file is from');
    return printFile(ctx, target, file);
  }
  const result = await withReadLedger(ctx, async (ledger) => {
    const visible = await visibleFor(ledger, ctx.home.dir);
    const which: { task?: string; goal?: string } =
      target === undefined ? {} : await taskOrGoal(ledger, target);
    const outputs = await listOutputs(ledger, ctx.home.dir, visible, {
      ...which,
      ...(type === undefined ? {} : { type }),
    });
    // What a code task handed in beyond its report (R05 M8): its worktree, branch, commits and
    // the files it changed, for a named task or each task of a named goal.
    const tasks =
      which.task !== undefined
        ? [which.task]
        : which.goal !== undefined
          ? (await ledger.tasks({ goal: which.goal })).map((one) => one.id)
          : [];
    const git =
      tasks.length > 0
        ? gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings: await ctx.settings() })
        : undefined;
    for (const task of tasks) {
      const project = (await ledger.task(task))?.project;
      if (await visible.hide(project)) continue;
      const work = await workOutputs(ledger, ctx.home.dir, task, {
        ...(git ? { git } : {}),
        reported: outputs.filter((one) => one.task === task),
      });
      outputs.push(...work.filter((one) => type === undefined || one.type === type));
    }
    return { outputs, hidden: visible.lines() };
  });
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(result)}\n`);
    return;
  }
  const lines = result.outputs.map(line);
  if (lines.length === 0) {
    lines.push(target === undefined ? 'no outputs yet' : `no outputs for ${target}`);
  } else if (target === undefined && result.outputs.length === LATEST_OUTPUTS) {
    lines.push(`(the latest ${LATEST_OUTPUTS}; name a task or goal for all of its outputs)`);
  }
  ctx.io.stdout([...lines, ...result.hidden].map((one) => `${one}\n`).join(''));
}

export const outputsCommand: CommandSpec = {
  name: 'outputs',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  sameForAll: true,
  summary: 'list what tasks produced and where each output is',
  needsHome: true,
  configure(command) {
    command
      .argument('[task-or-goal]', "a task's or goal's id, or 6 or more of its last characters")
      .argument('[file]', "with a task: print this file's text from the commit it handed in")
      .option('--type <type>', 'only outputs of this type, e.g. file, doc, pr');
  },
  async run(ctx, args, options) {
    await run(
      ctx,
      args[0] === undefined ? undefined : String(args[0]),
      options.type === undefined ? undefined : String(options.type),
      args[1] === undefined ? undefined : String(args[1]),
    );
  },
};
