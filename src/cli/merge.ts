// `antctl merge <task|pr> [--commit <sha>]` and `antctl merge rules <project>` (FR-06.13,
// FR-06.14, ADR-0014; P08 point 0.12): by you, or by a run whose agent has the `pull-requests`
// ability; anyone else is refused (exit 3) and recorded. A run's call goes over the pipe serving
// it, like `report`, and the serving process merges, under the repository's merge lease; yours is
// merged by this command itself.
import { coreCaller } from './caller.js';
import { EXIT, QuietExit, RefusedError, UsageError, type ExitCode } from '../errors.js';
import { ghRunner } from '../host-api/github.js';
import type { HostDeps } from '../host-api/requests.js';
import type { Ledger } from '../ledger/ledger.js';
import {
  mergeTask,
  refreshRules,
  targetTask,
  undoMerge,
  type MergeResult,
} from '../merge/merge.js';
import { keptRules, rulesText } from '../merge/rules.js';
import { COMMAND, PIPE_ENV } from '../name.js';
import { sendToPipe } from '../pipe/client.js';
import { PIPE_INTERFACE, type MergeCall } from '../pipe/protocol.js';
import { gitEnvOf } from '../worktrees/git.js';
import type { CommandSpec, Context } from './context.js';
import { mergeRulesLines } from './merge-rules-line.js';
import { withLedger } from './open.js';

/** How this command reaches the repositories and the host: your environment, and `gh`. */
export async function cliHostDeps(ctx: Context, ledger: Ledger): Promise<HostDeps> {
  const git = gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings: await ctx.settings() });
  return {
    ledger: ledger.as(coreCaller()),
    home: ctx.home.dir,
    git,
    gh: ctx.io.gh ?? ghRunner(git.env),
  };
}

/** A merge that didn't happen, by a conflict or because it is yours to make, fails the command. */
function exitOf(status: MergeResult['status']): ExitCode {
  return status === 'conflict' || status === 'handed' ? EXIT.failed : EXIT.ok;
}

/** A merge's outcome as fields, for `--json` (P19 points 9 and 12). */
function resultFields(
  result: Pick<MergeResult, 'status' | 'text' | 'commit' | 'mergedAs'> & {
    task?: string | undefined;
  },
): Record<string, unknown> {
  return {
    ...(result.task === undefined ? {} : { task: result.task }),
    status: result.status,
    merged: result.status === 'merged' || result.status === 'in-place',
    exit: exitOf(result.status),
    ...(result.commit ? { commit: result.commit } : {}),
    ...(result.mergedAs ? { mergedAs: result.mergedAs } : {}),
    text: result.text,
  };
}

/** A merge's outcome as a line. */
function resultText(result: MergeResult): string {
  return `${result.text}\n`;
}

async function run(
  ctx: Context,
  target: string,
  project: string | undefined,
  options: { commit?: string; undo?: boolean },
): Promise<void> {
  const rules = target === 'rules';
  if (rules && options.undo) throw new UsageError('give a task to undo, not `rules`');
  if (rules && !project) throw new UsageError(`\`${COMMAND} merge rules\` needs the project`);
  if (!rules && project !== undefined) {
    throw new UsageError(`\`${COMMAND} merge\` takes one task or pull request, not "${project}"`);
  }
  if (options.undo) {
    const undone = await withLedger(
      ctx,
      async (ledger) => {
        ledger.onlyYou('merge --undo');
        const deps = await cliHostDeps(ctx, ledger);
        return undoMerge(deps, target);
      },
      { poke: true, record: true },
    );
    if (ctx.json) ctx.io.stdout(`${JSON.stringify({ ...undone, undone: true }, null, 2)}\n`);
    else ctx.io.stdout(`${undone.text}\n`);
    return;
  }
  const call = {
    target,
    ...(rules ? { rules: project! } : {}),
    ...(options.commit ? { commit: options.commit } : {}),
  };
  const caller = ctx.caller();
  let address: string | undefined;
  let message: MergeCall | undefined;
  if (caller.kind === 'token') {
    address = ctx.io.env[PIPE_ENV];
    if (!address) {
      throw new RefusedError(`nothing serves this run's calls: ${PIPE_ENV} isn't set`, {
        fix: `run \`${COMMAND} merge\` from the run's own shell`,
      });
    }
    message = { v: PIPE_INTERFACE, type: 'merge', token: caller.token, ...call };
  } else {
    const local = await withLedger<
      | { pipe: string; run: string }
      | { text: string; data: object; exit?: 'refused'; code?: ExitCode }
    >(
      ctx,
      async (ledger) => {
        const verified = ledger.verifiedCaller;
        if (verified.kind === 'run') {
          const pipe = (await ledger.run(verified.run))?.pipe;
          if (!pipe)
            throw new RefusedError(`nothing serves run ${verified.run}'s calls: it has no pipe`);
          return { pipe, run: verified.run };
        }
        const deps = await cliHostDeps(ctx, ledger);
        if (rules) {
          const text = rulesText(project!, await refreshRules(deps, project!));
          return { text: `${text}\n`, data: { project: project!, text } };
        }
        // The project's merge rules, once, before its first merge (P30 point 5); a project with
        // none kept yet gets them after the merge has read them.
        const taskProject = await targetTask(ledger, target)
          .then((task) => task.project)
          .catch(() => null);
        const before =
          taskProject === null || ctx.json
            ? []
            : await mergeRulesLines(ledger, ctx.home.dir, taskProject);
        const result = await mergeTask(deps, {
          by: 'you',
          target,
          ...(options.commit ? { commit: options.commit } : {}),
        });
        const after =
          before.length > 0 || taskProject === null || ctx.json || result.status === 'refused'
            ? []
            : await mergeRulesLines(
                ledger,
                ctx.home.dir,
                taskProject,
                await keptRules(ctx.home.dir, taskProject),
              );
        return {
          text:
            [...before, ...after]
              .map(
                (line) => `${line}
`,
              )
              .join('') + resultText(result),
          data: resultFields(result),
          code: exitOf(result.status),
          ...(result.status === 'refused' ? { exit: 'refused' as const } : {}),
        };
      },
      { poke: true, record: true },
    );
    if ('text' in local) {
      if (local.exit === 'refused')
        throw new RefusedError(local.text.trim().replace(/^not merged: /, 'not merged: '));
      ctx.io.stdout(ctx.json ? `${JSON.stringify(local.data, null, 2)}\n` : local.text);
      // Thrown once the ledger is closed, so nothing written is lost.
      if (local.code) throw new QuietExit(local.code);
      return;
    }
    address = local.pipe;
    message = { v: PIPE_INTERFACE, type: 'merge', run: local.run, pid: process.pid, ...call };
  }
  const reply = await sendToPipe(address, message);
  if (!reply.ok) throw new RefusedError(reply.refused);
  if (reply.status === 'refused') throw new RefusedError(reply.text ?? 'not merged');
  if (ctx.json) {
    // The same fields as a merge run here, in place included (P19 point 9).
    const fields = resultFields({
      status: reply.status as MergeResult['status'],
      text: reply.text ?? '',
      ...(reply.task === undefined ? {} : { task: reply.task }),
      ...(reply.commit === undefined ? {} : { commit: reply.commit }),
      ...(reply.mergedAs === undefined ? {} : { mergedAs: reply.mergedAs }),
    });
    ctx.io.stdout(`${JSON.stringify(fields, null, 2)}\n`);
  } else ctx.io.stdout(`${reply.text ?? ''}\n`);
  const code = exitOf(reply.status as MergeResult['status']);
  if (code !== EXIT.ok) throw new QuietExit(code);
}

export const mergeCommand: CommandSpec = {
  name: 'merge',
  summary:
    'merge the exact commit a task handed in; `--undo` reverts a local merge; `merge rules <project>` reads its rules again',
  needsHome: true,
  configure(command) {
    command
      .argument('<target>', 'a task, a pull request (its link or number), or `rules`')
      .argument('[project]', 'with `rules`: the project')
      .option('--commit <sha>', 'the commit you mean; refused unless it is the one handed in')
      .option('--undo', 'revert the local merge commit for this task (yours only)');
  },
  async run(ctx, args, options) {
    await run(
      ctx,
      String(args[0]),
      args[1] === undefined ? undefined : String(args[1]),
      options as { commit?: string; undo?: boolean },
    );
  },
};
