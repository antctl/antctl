// `antctl diff <task or flow run>` (FR-06.22, P18 phase 2, R06 B3/M5): shows the unified diff of a
// task's handed-in commit (even after its worktree was removed), or the file-history changes for a
// task in a folder without version control. `diff --run <run>` shows a run's recorded file changes,
// from file history's store (P23 point 4). A flow run shows everything it changed (P92).
import { AppError, UsageError } from '../errors.js';
import { notSavedOf, notSavedWords } from '../reports/saved.js';
import { mustSee, projectOfRun, visibleFor } from '../ledger/visible.js';
import type { FlowRunRow, Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { recordedDiff, seenChanges, taskChange } from '../outputs/change.js';
import { runChange, type RunChange } from '../outputs/run-change.js';
import type { CommandSpec, Context } from './context.js';
import { MIN_PREFIX, resolveId, shortId } from './ids.js';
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

/**
 * The task or agent run, or the flow run, that `text` ends; a usage error when it ends both, so a
 * flow run never takes the place of what the id meant before.
 */
async function resolveTarget(
  ledger: Ledger,
  what: 'task' | 'run',
  text: string,
): Promise<{ id: string } | { flow: FlowRunRow }> {
  const end = text.trim().toLowerCase();
  const word = what === 'task' ? 'task' : 'agent run';
  const fix = `\`${COMMAND} status\` shows tasks and runs, \`${COMMAND} flow runs\` flow runs`;
  if (end.length < MIN_PREFIX) {
    throw new UsageError(
      `give at least ${MIN_PREFIX} characters of the id of a ${word} or flow run, not "${text}"`,
      { fix },
    );
  }
  const ids = await ledger.idsEndingWith(what === 'task' ? 'tasks' : 'runs', end);
  const flows = (await ledger.flowRuns()).filter((run) => run.id.endsWith(end));
  if (ids.length + flows.length === 0) {
    throw new AppError(`there's no ${word} or flow run ${text}`, { fix });
  }
  if (ids.length > 0 && flows.length > 0) {
    const all = [...ids, ...flows.map((run) => run.id)].join(', ');
    throw new UsageError(`"${text}" ends both a ${word} and a flow run: ${all}`, {
      fix: 'give more of the id',
    });
  }
  if (flows.length > 1) {
    const all = flows.map((run) => run.id).join(', ');
    throw new UsageError(`"${text}" ends more than one flow run: ${all}`, {
      fix: 'give more of the id',
    });
  }
  // More than one of the other kind: the same words as everywhere else.
  return flows[0] ? { flow: flows[0] } : { id: await resolveId(ledger, what, end) };
}

/** Everything a flow run changed. */
async function flowDiff(ctx: Context, ledger: Ledger, run: FlowRunRow) {
  const visible = await visibleFor(ledger, ctx.home.dir);
  const { git } = await cliHostDeps(ctx, ledger);
  const change = await runChange({ ledger, home: ctx.home.dir, git, visible }, run);
  return { kind: change.from, flowRun: run.id, ...change };
}

/** How many names one line of what is left out holds. */
const NAMES = 10;

/** What a person reads beside a flow run's diff: what isn't in it, and what it compares with. */
function remarks(out: RunChange): string[] {
  const lines = [...Map.groupBy(out.notShown, (one) => one.why)].map(([why, files]) => {
    const named = files.slice(0, NAMES).map((one) => one.path);
    const more = files.length > NAMES ? ` and ${files.length - NAMES} more` : '';
    // A file can be in the diff with only a part of its change.
    const part = out.files.some((one) => one.path === files[0]!.path);
    return `${part ? 'shown in part' : 'not shown'}: ${named.join(', ')}${more} (${why})`;
  });
  const old = out.before.length;
  if (old > 0) {
    const [files, them] = old === 1 ? ['file was', 'it'] : ['files were', 'them'];
    lines.push(
      `${old} more ${files} changed before the flow started; a command of it may have changed ${them} too`,
    );
  }
  for (const { step, task } of out.notJoined) {
    lines.push(
      `not in your folder: step ${step} worked in a copy; ${COMMAND} diff ${shortId(task)} shows it`,
    );
  }
  if (out.from === 'files' && out.unrecorded) {
    lines.push('no change was recorded for a command step, so what it changed is not here');
  }
  if (out.from === 'git' && out.ended) {
    lines.push(
      'the flow has ended: this compares with your folder as it is now, so later edits show too',
    );
  }
  return lines;
}

/** Prints a flow run's change: the diff alone on stdout, so it can be piped. */
function writeFlowDiff(ctx: Context, out: Awaited<ReturnType<typeof flowDiff>>): void {
  if (ctx.json) {
    const { kind, flowRun, project, files, diff, notShown, before, notJoined, ended } = out;
    const all = { kind, flowRun, project, files, diff, notShown, before, notJoined, ended };
    ctx.io.stdout(`${JSON.stringify(all, null, 2)}\n`);
    return;
  }
  if (out.diff !== '') {
    ctx.io.stdout(out.diff.endsWith('\n') ? out.diff : `${out.diff}\n`);
  } else if (out.notShown.length === 0 && out.notJoined.length === 0) {
    ctx.io.stdout(
      out.from === 'files'
        ? `flow run ${shortId(out.flowRun)}: no change was recorded\n`
        : `flow run ${shortId(out.flowRun)} changed no file\n`,
    );
  }
  for (const line of remarks(out)) ctx.io.stderr(`${line}\n`);
}

export const diffCommand: CommandSpec = {
  name: 'diff',
  reads: true,
  sameForAll: true,
  summary: 'show the diff of what a task, a run of an agent or a whole flow run changed',
  needsHome: true,
  configure(command) {
    command
      .argument('[task]', 'the id of a task or of a flow run (or its end)')
      .option('--run <run>', 'one run of an agent, or a flow run: what was changed in it');
  },
  async run(ctx, args, options) {
    const target = args[0] === undefined ? undefined : String(args[0]);
    const runArg = options.run as string | undefined;
    if ((target === undefined) === (runArg === undefined)) {
      throw new UsageError('give a task, a flow run or --run <run>, one of them');
    }
    const out = await withReadLedger(ctx, async (ledger) => {
      const found = await resolveTarget(
        ledger,
        target !== undefined ? 'task' : 'run',
        target ?? runArg!,
      );
      if ('flow' in found) return flowDiff(ctx, ledger, found.flow);
      if (target !== undefined) return taskDiff(ctx, ledger, found.id);
      const run = found.id;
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
    if ('flowRun' in out) {
      writeFlowDiff(ctx, out);
      return;
    }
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
