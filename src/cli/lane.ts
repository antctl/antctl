import { modelHint } from '../adapters/facts.js';
import { detectTool } from '../adapters/detect.js';
import { flagsCommand } from './lane-flags.js';
import { otherCompaniesCommand, similarCommand } from './lane-similar.js';
import { AppError, UsageError } from '../errors.js';
import { capWords, isToolCap, setToolCap, toolCaps, TOOL_CAPS } from '../lanes/caps.js';
import { readLanes, type Lane } from '../lanes/lanes-file.js';
import { resolveLane } from '../lanes/resolve.js';
import { SET_TIERS, isSetTier, setLaneTier } from '../lanes/tier.js';
import { upkeepLanes } from '../lanes/upkeep.js';
import { COMMAND } from '../name.js';
import { coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { guardedLoader, redactionNotices, withLedger } from './open.js';

/** The lane `name` in lanes.toml. */
async function knownLane(ctx: Context, name: string): Promise<Lane> {
  const { file } = await readLanes(ctx.home.dir);
  const lane = file.lanes[resolveLane(file.lanes, name)];
  if (!lane) {
    throw new AppError(`there's no model named "${name}" in lanes.toml`, {
      fix: `see the models with \`${COMMAND} status\`${await modelHint(name, Object.keys(file.lanes))}`,
    });
  }
  return lane;
}

/** The lanes `name` stands for: that lane, or all lanes of the tool of that name. */
export async function lanesNamed(
  ctx: Context,
  name: string,
): Promise<{ lanes: string[]; tool?: string }> {
  const { file } = await readLanes(ctx.home.dir);
  if (file.lanes[name]) return { lanes: [name] };
  const lanes = Object.entries(file.lanes)
    .filter(([, lane]) => lane.tool === name)
    .map(([lane]) => lane);
  if (lanes.length > 0) return { lanes, tool: name };
  const short = resolveLane(file.lanes, name);
  if (file.lanes[short]) return { lanes: [short] };
  throw new AppError(`there's no model or tool named "${name}" in lanes.toml`, {
    fix: `see the models with \`${COMMAND} status\`${await modelHint(name, Object.keys(file.lanes))}`,
  });
}

const plural = (n: number): string => `${n} model${n === 1 ? '' : 's'}`;

/**
 * Detects one agent tool and keeps its lanes in step (FR-08.07, FR-15.10): a model it gained gets
 * its lane, paused like the rest while the tool is off. Other tools' lanes aren't touched. Returns
 * the models added, or why the tool couldn't be checked.
 */
async function checkTool(
  ctx: Context,
  tool: string,
): Promise<{ added: string[] } | { note: string }> {
  const settings = await ctx.settings();
  return withLedger(ctx, async (ledger) => {
    const part = (await guardedLoader(ctx, ledger).effective('adapter')).get(tool)?.part;
    if (!part) return { note: `${tool} has no adapter, so its models weren't checked` };
    const report = await withHost(
      ctx,
      (host) =>
        detectTool(tool, part, {
          host,
          env: ctx.io.env,
          baseEnvironment: settings.runs.baseEnvironment,
        }),
      settings,
    );
    if (report.status !== 'ready') {
      const why = report.fix ?? report.message ?? report.status;
      return {
        note: `${report.label} isn't ready (${why}), so its models weren't checked; \`${COMMAND} doctor\` says more`,
      };
    }
    const upkeep = await upkeepLanes(ledger.as(coreCaller()), ctx.home.dir, [report], {
      only: [tool],
    });
    for (const line of redactionNotices(upkeep.recorded)) ctx.io.stderr(`${line}\n`);
    if (upkeep.error) return { note: `${upkeep.error.message}; its new models weren't added` };
    if (upkeep.busy) {
      return { note: "its new models weren't added: another process is recording file history" };
    }
    return { added: upkeep.added.map((lane) => lane.name) };
  });
}

const pauseCommand: CommandSpec = {
  name: 'pause',
  summary: 'stop new runs on a model, or on all models of a tool; running ones finish',
  needsHome: true,
  configure(command) {
    command.argument('<lane>', 'a model (claude-code/sonnet) or a tool (codex): all its models');
  },
  async run(ctx, args) {
    const lane = String(args[0]);
    const named = await lanesNamed(ctx, lane);
    if (named.tool !== undefined) {
      await withLedger(ctx, async (ledger) => {
        const rows = await ledger.setLaneStates(
          named.lanes.map((one) => ({
            lane: one,
            pause: 'you' as const,
            reason: `${COMMAND} lane pause ${lane}`,
          })),
        );
        ctx.io.stdout(
          rows.length === 0
            ? `${lane} is already paused\n`
            : `${lane} is off: it gets no work (${plural(named.lanes.length)}; \`${COMMAND} lane resume ${lane}\` turns it on)\n`,
        );
      });
      return;
    }
    await withLedger(ctx, async (ledger) => {
      // Your pause is its own fact, also on a lane an adapter failure paused (FR-08.08).
      const [row] = await ledger.setLaneStates([
        { lane, pause: 'you', reason: `${COMMAND} lane pause` },
      ]);
      ctx.io.stdout(
        row
          ? `paused ${lane}: it gets no new runs until \`${COMMAND} lane resume ${lane}\` (row #${row.seq})\n`
          : `${lane} is already paused\n`,
      );
    });
  },
};

const resumeCommand: CommandSpec = {
  name: 'resume',
  summary: 'let a paused model, or a paused tool, get runs again',
  needsHome: true,
  configure(command) {
    command.argument('<lane>', 'a model (claude-code/sonnet) or a tool (codex): all its models');
  },
  async run(ctx, args) {
    const lane = String(args[0]);
    let named = await lanesNamed(ctx, lane);
    if (named.tool !== undefined) {
      // The tool is checked first, so models it gained while off come on with it (FR-08.07).
      const checked = await checkTool(ctx, named.tool).catch((error: unknown) => ({
        note: `its models weren't checked: ${error instanceof Error ? error.message : String(error)}`,
      }));
      if ('added' in checked) named = await lanesNamed(ctx, lane);
      else ctx.io.stderr(`note: ${checked.note}\n`);
      const added = 'added' in checked ? checked.added : [];
      await withLedger(ctx, async (ledger) => {
        const rows = await ledger.setLaneStates(
          named.lanes.map((one) => ({
            lane: one,
            reason: `${COMMAND} lane resume ${lane}`,
            clears: ['you', 'adapter'] as const,
            only: ['paused'] as const,
          })),
        );
        const fresh = added.length > 0 ? `, ${added.length} new: ${added.join(', ')}` : '';
        ctx.io.stdout(
          rows.length === 0
            ? `${lane} isn't paused: nothing to do${added.length > 0 ? ` (${plural(added.length)} added: ${added.join(', ')})` : ''}\n`
            : `${lane} is on: it may get work (${plural(rows.length)}${fresh}; \`${COMMAND} doctor\` checks any that can't be ready)\n`,
        );
      });
      return;
    }
    const { pool } = await knownLane(ctx, lane);
    await withLedger(ctx, async (ledger) => {
      const now = (await ledger.laneStates()).get(lane);
      if (now?.state !== 'paused') {
        ctx.io.stdout(`${lane} isn't paused (${now?.state ?? 'not checked yet'}): nothing to do\n`);
        return;
      }
      // Both pauses go (FR-08.08); its other facts (installed, its pool's quota) stay as they
      // are, so the lane is what they say now.
      const [row] = await ledger.setLaneStates([
        { lane, reason: `${COMMAND} lane resume`, clears: ['you', 'adapter'] },
      ]);
      const back = (await ledger.laneStates()).get(lane)!;
      const what =
        back.state === 'disabled'
          ? `disabled again; \`${COMMAND} doctor\` checks whether it can be ready`
          : back.state === 'capped'
            ? `capped: above its tool's cap (\`${COMMAND} lane cap ${lane.split('/')[0]} all\` lifts it)`
            : back.state === 'out-of-quota'
              ? `out-of-quota while pool ${pool} is out${back.until ? ` (until ${back.until})` : ''}`
              : 'ready again';
      ctx.io.stdout(`resumed ${lane}: it is ${what} (row #${row?.seq ?? '?'})\n`);
    });
  },
};

const toggleCommand: CommandSpec = {
  name: 'toggle',
  summary: "switch a model's whole tool off, or on again when all its models are off",
  needsHome: true,
  configure(command) {
    command.argument('<lane>', 'a model or a tool; the tool of the model is switched');
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const named = await lanesNamed(ctx, name);
    const { file } = await readLanes(ctx.home.dir);
    const tool = named.tool ?? file.lanes[named.lanes[0]!]!.tool;
    const lanes = Object.entries(file.lanes).filter(([, lane]) => lane.tool === tool);
    const states = await withLedger(ctx, (ledger) => ledger.laneStates());
    const off = lanes.every(([lane]) => states.get(lane)?.state === 'paused');
    await (off ? resumeCommand : pauseCommand).run(ctx, [tool], options);
  },
};

// `antctl lane cap <tool> cheap|mid|all` (FR-08.27): which tiers of a tool's lanes may get work.
const capCommand: CommandSpec = {
  name: 'cap',
  summary: `set which of a tool's models may get work: ${TOOL_CAPS.join(', ')}`,
  needsHome: true,
  configure(command) {
    command
      .argument(
        '[tool]',
        'an agent tool (claude-code), or all for every tool at once; without it, every tool and its cap',
      )
      .argument('[cap]', 'cheap (cheap models only), mid (cheap and mid) or all')
      .addHelpText(
        'after',
        `\nExample:\n  ${COMMAND} lane cap all cheap   only the cheap models get work, on every tool`,
      );
  },
  async run(ctx, args) {
    const named = args[0] === undefined ? undefined : String(args[0]);
    const cap = args[1] === undefined ? undefined : String(args[1]);
    // `lane cap all cheap` caps every tool at once (P30 point 5); `all` alone lists them.
    const tool = named === 'all' && cap === undefined ? undefined : named;
    if (tool === 'all' && cap !== undefined) {
      if (!isToolCap(cap)) {
        throw new UsageError(`"${cap}" isn't a cap`, { fix: `use ${TOOL_CAPS.join(', ')}` });
      }
      const tools = [...(await toolCaps(ctx.home.dir)).keys()];
      if (tools.length === 0) {
        ctx.io.stdout('no agent tools in lanes.toml\n');
        return;
      }
      const changes = await withLedger(ctx, async (ledger) => {
        const done = [];
        for (const one of tools) {
          done.push({ ...(await setToolCap(ledger, ctx.home.dir, one, cap)), tool: one });
        }
        return done;
      });
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify(changes, null, 2)}\n`);
        return;
      }
      const capped = changes.flatMap((change) => change.capped);
      ctx.io.stdout(
        `${tools.join(', ')}: ${cap} now (${capWords(cap)})${
          capped.length === 0 ? '' : `; capped, no new runs: ${capped.join(', ')}`
        }\n`,
      );
      return;
    }
    if (tool === undefined || cap === undefined) {
      const caps = await toolCaps(ctx.home.dir);
      const shown = tool === undefined ? [...caps] : [...caps].filter(([one]) => one === tool);
      if (tool !== undefined && shown.length === 0) await lanesNamed(ctx, tool);
      ctx.io.stdout(
        ctx.json
          ? `${JSON.stringify(Object.fromEntries(shown), null, 2)}\n`
          : shown.length === 0
            ? 'no agent tools in lanes.toml\n'
            : shown.map(([one, value]) => `${one}: ${value} (${capWords(value)})\n`).join(''),
      );
      return;
    }
    if (!isToolCap(cap)) {
      throw new UsageError(`"${cap}" isn't a cap`, { fix: `use ${TOOL_CAPS.join(', ')}` });
    }
    const change = await withLedger(ctx, (ledger) => setToolCap(ledger, ctx.home.dir, tool, cap));
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify(change, null, 2)}\n`);
      return;
    }
    const was =
      change.previous === cap
        ? `${tool} is ${cap} already`
        : `${tool} is ${cap} now (was ${change.previous})`;
    const capped =
      change.capped.length === 0
        ? 'all its models may get work'
        : `capped, no new runs: ${change.capped.join(', ')}`;
    ctx.io.stdout(`${was}; ${capped}\n`);
  },
};

// `antctl lane tier <lane> strong|mid|cheap` (FR-08.06): which work a model may get by itself.
const tierCommand: CommandSpec = {
  name: 'tier',
  summary: `set a model's tier: ${SET_TIERS.join(', ')}`,
  needsHome: true,
  configure(command) {
    command
      .argument('<lane>', 'a model, e.g. antigravity/gemini-4-hydrogen')
      .argument(
        '<tier>',
        'cheap or mid: it may get work nobody named a model for; strong: only when someone names it',
      );
  },
  async run(ctx, args) {
    const tier = String(args[1]);
    if (!isSetTier(tier)) {
      throw new UsageError(`"${tier}" isn't a tier`, { fix: `use ${SET_TIERS.join(', ')}` });
    }
    const { file } = await readLanes(ctx.home.dir);
    const lane = resolveLane(file.lanes, String(args[0]));
    const change = await withLedger(ctx, (ledger) => setLaneTier(ledger, ctx.home.dir, lane, tier));
    for (const line of redactionNotices(change.recorded)) ctx.io.stderr(`${line}\n`);
    if (ctx.json) {
      const { previous, capped } = change;
      ctx.io.stdout(`${JSON.stringify({ lane, tier, previous, capped }, null, 2)}\n`);
      return;
    }
    const was =
      change.previous === tier
        ? `${lane} is ${tier} already`
        : `${lane} is ${tier} now (was ${change.previous === 'unconfirmed' ? 'without a tier' : change.previous})`;
    const means = change.capped
      ? `it gets no work: above its tool's cap (\`${COMMAND} lane cap ${file.lanes[lane]!.tool} all\` lifts it)`
      : tier === 'strong'
        ? 'it gets work only when someone names it'
        : 'it may get work nobody named a model for';
    ctx.io.stdout(`${was}: ${means}\n`);
  },
};

// `antctl lane pause|resume|toggle <lane or tool>` (P03 phase 3; FR-08.08): recorded in the ledger with who did it.
export const laneCommand: CommandSpec = {
  name: 'lane',
  summary: `pause or resume a model, or all of a tool's; \`lane cap all cheap\` uses only cheap models`,
  needsHome: true,
  subcommands: [
    pauseCommand,
    resumeCommand,
    toggleCommand,
    tierCommand,
    capCommand,
    flagsCommand,
    similarCommand,
    otherCompaniesCommand,
  ],
  run() {
    throw new UsageError('say what to do with the model', {
      fix: `use \`${COMMAND} lane pause <lane>\` or \`${COMMAND} lane resume <lane>\``,
    });
  },
};
