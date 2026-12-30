// `antctl diff <task>` (FR-06.22, P18 phase 2, R06 B3/M5): shows the unified diff of a task's
// handed-in commit (even after its worktree was removed), or the file-history changes for a task
// in a folder without version control. `diff --run <run>` shows a run's recorded file changes, from
// file history's store (P23 point 4).
import { AppError, UsageError } from '../errors.js';
import { notSavedOf, notSavedWords } from '../reports/saved.js';
import { mustSee, projectOfRun, visibleFor } from '../ledger/visible.js';
import type { Ledger } from '../ledger/ledger.js';
import { recordedDiff, seenChanges, taskChange } from '../outputs/change.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { cliHostDeps } from './merge.js';
import { withReadLedger } from './read-ledger.js';

export { parseNumstat, seenChanges } from '../outputs/change.js';

/** The task's diff: its handed-in commits, else the file-history rows of its runs. */
async function taskDiff(ctx: Context, ledger: Ledger, id: string) {
  const task = (await ledger.task(id))!;
  const visible = await visibleFor(ledger, ctx.home.dir);
  await mustSee(visible, task.project);
  const lost = await notSavedOf(ledger, id);
  if (lost) throw new AppError(`task ${shortId(id)} is ${task.state}, ${notSavedWords(lost)}`);
  const { git } = await cliHostDeps(ctx, ledger);
  const change = await taskChange({ ledger, home: ctx.home.dir, git, visible }, task, {
    stat: true,
  });
  if (change.kind === 'git') {
    return {
      kind: 'git' as const,
      task: id,
      project: task.project,
      commit: change.commit,
      branch: change.branch,
      files: change.files,
      diff: change.diff === '' ? '' : `${change.stat}\n\n${change.diff}`,
    };
  }
  // `--json` names each file as file history does.
  const files = change.files.map(({ recorded, ...file }) => ({
    ...file,
    path: recorded ?? file.path,
  }));
  return { kind: 'files' as const, task: id, project: task.project, files, diff: change.diff };
}

export const diffCommand: CommandSpec = {
  name: 'diff',
  reads: true,
  sameForAll: true,
  summary:
    'show the diff of what a task or run changed (its handed-in commit or recorded file changes)',
  needsHome: true,
  configure(command) {
    command
      .argument('[task]', 'a task id (or its end)')
      .option('--run <run>', "a run's recorded file changes, from file history's store");
  },
  async run(ctx, args, options) {
    const target = args[0] === undefined ? undefined : String(args[0]);
    const runArg = options.run as string | undefined;
    if ((target === undefined) === (runArg === undefined)) {
      throw new UsageError('give a task or --run <run>, one of them');
    }
    const out = await withReadLedger(ctx, async (ledger) => {
      if (target !== undefined)
        return taskDiff(ctx, ledger, await resolveId(ledger, 'task', target));
      const run = await resolveId(ledger, 'run', runArg!);
      const visible = await visibleFor(ledger, ctx.home.dir);
      const row = await ledger.run(run);
      if (row && !visible.all) await mustSee(visible, await projectOfRun(ledger, row));
      const changes = await seenChanges(visible, await ledger.runFileChanges(run));
      // A worktree run records no file changes: its task's handed-in commit is its diff.
      const task = row?.task;
      if (changes.length === 0 && task) return taskDiff(ctx, ledger, task);
      return {
        kind: 'files' as const,
        run,
        ...(await recordedDiff(ledger, ctx.home.dir, changes)),
      };
    });
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify(out, null, 2)}\n`);
      return;
    }
    if (!out.diff.trim()) {
      ctx.io.stdout(
        'run' in out
          ? `run ${shortId(out.run)} changed no file\n`
          : `task ${shortId(out.task)} changed no file\n`,
      );
      return;
    }
    ctx.io.stdout(out.diff.endsWith('\n') ? out.diff : `${out.diff}\n`);
  },
};
