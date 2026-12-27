import { declareLoadedKeys } from '../abilities/load.js';
import { UsageError } from '../errors.js';
import {
  changeLimit,
  limitFromText,
  type LimitChanged,
  type LimitRequest,
} from '../limits/change.js';
import { readLanes } from '../lanes/lanes-file.js';
import { resolveLane } from '../lanes/resolve.js';
import { COMMAND } from '../name.js';
import { confirmChange } from './confirm.js';
import { plainValue } from './create.js';
import type { CommandSpec, Context } from './context.js';
import { guardedLoader, redactionNotices, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { toolProgramNames } from './tools.js';

/** `allowed_lanes` items as full lane names: a short form that names one lane alone is spelled out (P50). */
async function withFullLanes(ctx: Context, request: LimitRequest): Promise<LimitRequest> {
  if (request.key !== 'allowed_lanes' || !Array.isArray(request.value)) return request;
  const { file } = await readLanes(ctx.home.dir);
  const value = request.value.map((item: unknown) =>
    typeof item === 'string' && !item.endsWith('/*') ? resolveLane(file.lanes, item) : item,
  );
  return { ...request, value };
}

/** Runs one change, asking for your typed confirmation when it must (ADR-0009 §8). */
async function run(ctx: Context, asked: LimitRequest): Promise<void> {
  const request = await withFullLanes(ctx, asked);
  const changed: LimitChanged = await withLedger(
    ctx,
    async (ledger) => {
      // The keys the loaded abilities declare can be set too (FR-03.03, P08 point 0.2).
      await declareLoadedKeys(guardedLoader(ctx, ledger));
      return changeLimit(
        {
          ledger,
          home: ctx.home.dir,
          confirm: async (change, command, about) =>
            confirmChange(
              {
                io: ctx.io,
                ledger,
                home: ctx.home.dir,
                toolPrograms: await toolProgramNames(ctx, ledger),
              },
              { change, command, about },
            ),
        },
        request,
      );
    },
    // A hand edit made before this change is recorded, with any mismatch, first.
    { record: true },
  );
  const what =
    request.value === undefined
      ? `${request.key} on ${changed.target}`
      : `${request.key} = ${request.text ?? String(request.value)} on ${changed.target}`;
  if (changed.same) {
    ctx.io.stdout(
      request.value === undefined
        ? `${changed.target} has no ${request.key}: nothing to remove\n`
        : `${what} already: nothing to change\n`,
    );
    return;
  }
  const lines = [
    `${request.value === undefined ? 'removed' : 'set'} ${what} (row #${changed.rows[0]!.seq})`,
    ...changed.cascaded.map((ref) => `  and on ${ref}, which it created`),
  ];
  // A budget says at once where it can't hold (FR-13.19).
  if (request.key === 'budget' && request.value !== undefined) {
    const { budgetHolds, budgetNotes } = await import('../quota/estimate.js');
    const { file } = await readLanes(ctx.home.dir);
    const holds = await withReadLedger(ctx, (ledger) => budgetHolds(ledger, file));
    const value = limitFromText('budget', request.value);
    lines.push(...budgetNotes(value, holds).map((note) => `  ${note}`));
  }
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  for (const line of redactionNotices(changed.recorded)) ctx.io.stderr(`${line}\n`);
}

const setCommand: CommandSpec = {
  name: 'set',
  // Loosening one you set takes your typed code; whether it loosens is known only as it runs.
  hardToUndo: true,
  terminal: { kind: 'prompt' },
  summary: 'set or change a limit',
  needsHome: true,
  configure(command) {
    command
      .argument('<target>', 'a person, process or project')
      .argument(
        '<key>',
        'agent keys: allowed_lanes, max_effort, can_assign, budget, max_depth, max_parallel, can_create_persons, can_create_mods, disk_budget, allowed_sites, proposals_to; project keys: allowed_vendors, budget',
      )
      .argument('<value>', 'its value, e.g. low, 50 (budget %), or a list: anthropic,openai');
  },
  async run(ctx, args) {
    const value = String(args[2]);
    await run(ctx, {
      name: String(args[0]),
      key: String(args[1]),
      value: plainValue(value),
      text: value,
    });
  },
};

const removeCommand: CommandSpec = {
  name: 'remove',
  hardToUndo: true,
  terminal: { kind: 'prompt' },
  summary: 'remove a limit',
  needsHome: true,
  configure(command) {
    command
      .argument('<target>', 'a person, process or project')
      .argument(
        '<key>',
        'the limit key (agent: max_effort, budget, allowed_lanes, ...; project: allowed_vendors, budget)',
      );
  },
  async run(ctx, args) {
    await run(ctx, { name: String(args[0]), key: String(args[1]) });
  },
};

// `antctl limit set|remove <agent|project> <key> [value]` (P05 phase 4; FR-03.14, FR-03.05–FR-03.07,
// ADR-0009 §3, §8): who may change what follows `decide`; loosening a limit you set takes your typed
// confirmation in your own terminal.
export const limitCommand: CommandSpec = {
  name: 'limit',
  summary: 'set or remove a limit on a person, process or project',
  needsHome: true,
  subcommands: [setCommand, removeCommand],
  run() {
    throw new UsageError('say what to do with the limit', {
      fix: `use \`${COMMAND} limit set <target> <key> <value>\` or \`${COMMAND} limit remove <target> <key>\``,
    });
  },
};
