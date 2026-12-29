// `lane similar` (which models can take over from each other, and changing the groups) and
// `lane other-companies` (whether another company's models may).
import path from 'node:path';
import { modelHint } from '../adapters/facts.js';
import { RefusedError, UsageError } from '../errors.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeRecorded } from '../history/recorder.js';
import { readPickFacts, unusable, type PickFacts, type PickRequest } from '../lanes/pick.js';
import { resolveLane } from '../lanes/resolve.js';
import { NO_FALLBACK } from '../lanes/fallback.js';
import { known, SHIPPED_SIMILAR, similarGroups } from '../lanes/similar.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import { loadSettings } from '../settings/settings.js';
import { planName } from '../setup/model-facts.js';
import type { CommandSpec, Context } from './context.js';
import { redactionNotices, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';

/** Why a model can't take work now, whoever asks; `usable now` when it can. */
function usableWords(facts: PickFacts, lane: string): string {
  const request: PickRequest = {
    lane,
    effort: 'medium',
    low: false,
    fallbacks: [],
    assignee: [],
    assigner: [],
    project: [],
    abilities: [],
    abilityParts: new Map(),
  };
  return unusable(facts, request, lane, undefined)?.why ?? 'usable now';
}

function groupLines(facts: PickFacts): string[] {
  const lines: string[] = [];
  for (const [name, group] of similarGroups(facts.lanes, facts.similar)) {
    const whose = group.written
      ? `yours, as written in ${SETTINGS_FILE}`
      : `${COMMAND}'s; a new model joins by its level`;
    lines.push(`${name} (${whose})`);
    const stars = (group.written ? (facts.similar?.[name] ?? []) : []).filter((one) =>
      one.includes('*'),
    );
    if (group.models.length === 0 && stars.length === 0) lines.push('  no model of yours');
    for (const model of group.models) {
      const plan = planName(facts.lanes.lanes[model]!.pool, facts.lanes);
      const star = stars.find((one) => known(facts.lanes, one) === model);
      const by = star === undefined ? '' : `  (the newest ${star})`;
      lines.push(`  ${model}  [${plan}]  ${usableWords(facts, model)}${by}`);
    }
    for (const star of stars) {
      if (known(facts.lanes, star) === undefined) lines.push(`  ${star}  no model of yours yet`);
    }
  }
  lines.push(
    `change one: \`${COMMAND} lane similar <group> add|remove <model>\`; \`${COMMAND} lane similar <group> reset\` goes back to ${COMMAND}'s`,
  );
  return lines;
}

/** Which models get work is yours to say, so a run can't. */
function onlyOutsideRuns(ledger: Ledger, command: string): void {
  if (ledger.verifiedCaller.kind === 'run') {
    throw new RefusedError("a run can't change who takes over from a model", {
      fix: `ask the owner to run \`${command}\``,
    });
  }
}

async function writeSetting(
  ctx: Context,
  keys: string[],
  value: string[] | boolean | null,
  command: string,
): Promise<void> {
  const recorded = await withLedger(ctx, async (ledger) => {
    onlyOutsideRuns(ledger, command);
    return writeRecorded(ledger, ctx.home.dir, async () => {
      await editTomlFile(path.join(ctx.home.dir, SETTINGS_FILE), [{ path: keys, value }]);
      return [SETTINGS_FILE];
    });
  });
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}

async function show(ctx: Context): Promise<void> {
  const facts = await withReadLedger(ctx, (ledger) => readPickFacts(ledger, ctx.home.dir));
  if (ctx.json) {
    const groups = [...similarGroups(facts.lanes, facts.similar)].map(([name, group]) => ({
      name,
      written: group.written,
      models: group.models.map((model) => ({
        model,
        pool: facts.lanes.lanes[model]!.pool,
        state: usableWords(facts, model),
      })),
    }));
    ctx.io.stdout(`${JSON.stringify({ groups })}\n`);
    return;
  }
  ctx.io.stdout(
    groupLines(facts)
      .map((line) => `${line}\n`)
      .join(''),
  );
}

export const similarCommand: CommandSpec = {
  name: 'similar',
  summary: 'which models can take over from each other; add, remove or reset a group',
  needsHome: true,
  configure(command) {
    command
      .argument('[group]', 'strong, mid, cheap or a group of yours')
      .argument('[action]', 'add, remove or reset')
      .argument('[model]', 'the model to add or remove');
  },
  async run(ctx, args) {
    const [group, action, model] = args.map((one) => (one === undefined ? undefined : String(one)));
    if (group === undefined) return show(ctx);
    const usage = `use \`${COMMAND} lane similar <group> add|remove <model>\` or \`${COMMAND} lane similar <group> reset\``;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(group) || group === NO_FALLBACK) {
      throw new UsageError(`"${group}" can't name a group`, { fix: usage });
    }
    const command = `${COMMAND} lane similar ${group} ${action ?? ''} ${model ?? ''}`.trim();
    if (action === 'reset') {
      const { settings } = await loadSettings(ctx.home.dir);
      if (settings.similar[group] !== undefined) {
        await writeSetting(ctx, ['similar', group], null, command);
      }
      ctx.io.stdout(
        SHIPPED_SIMILAR[group]
          ? `${group} is ${COMMAND}'s list again\n`
          : `the group ${group} is gone\n`,
      );
      return;
    }
    if ((action !== 'add' && action !== 'remove') || model === undefined) {
      throw new UsageError('say what to change', { fix: usage });
    }
    const facts = await withReadLedger(ctx, (ledger) => readPickFacts(ledger, ctx.home.dir));
    const star = model.includes('*');
    const lane = star ? model : resolveLane(facts.lanes.lanes, model);
    if (action === 'add' && known(facts.lanes, lane) === undefined) {
      const hint = await modelHint(model, Object.keys(facts.lanes.lanes));
      throw new UsageError(`there's no model "${model}" in lanes.toml`, {
        fix: `\`${COMMAND} status\` lists the models${hint}`,
      });
    }
    // A group of yours keeps its entries as you wrote them; one of the app's is written as it stands,
    // so nothing in it is lost.
    const now =
      facts.similar?.[group] ?? similarGroups(facts.lanes, facts.similar).get(group)?.models ?? [];
    // An entry goes by its own name, and by the model it stands for.
    const gone = (one: string): boolean =>
      one === lane || (!star && known(facts.lanes, one) === lane);
    if (action === 'remove' && !now.some(gone)) {
      ctx.io.stdout(`${lane} isn't in ${group}\n`);
      return;
    }
    const there = now.some((one) => one === lane || (!one.includes('*') && gone(one)));
    const next =
      action === 'remove' ? now.filter((one) => !gone(one)) : there ? now : [...now, lane];
    await writeSetting(ctx, ['similar', group], [...next], command);
    ctx.io.stdout(
      `${group}: ${next.join(', ') || 'empty'} (yours now: new models don't join it by themselves${next.some((one) => one.includes('*')) ? ', except through a *' : ''})\n`,
    );
  },
};

export const otherCompaniesCommand: CommandSpec = {
  name: 'other-companies',
  summary: "whether another company's equal models may take over when a plan is used up",
  needsHome: true,
  configure(command) {
    command.argument('<on|off>', 'on or off');
  },
  async run(ctx, args) {
    const said = String(args[0]).toLowerCase();
    if (said !== 'on' && said !== 'off') {
      throw new UsageError(`"${String(args[0])}" isn't on or off`);
    }
    await writeSetting(
      ctx,
      ['runs', 'fallback_any_vendor'],
      said === 'on' ? null : false,
      `${COMMAND} lane other-companies ${said}`,
    );
    ctx.io.stdout(
      said === 'on'
        ? "another company's equal models may take over when a plan is used up (a person.toml may still say no)\n"
        : "work stays with its own company's models\n",
    );
  },
};
