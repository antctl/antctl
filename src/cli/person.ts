// `antctl person add-project|remove-project <name> <project>` and `antctl person everywhere <name>
// on|off` (DESIGN A2 "A person belongs to its project", A9; P17): which projects a person works in.
// `antctl person show|set <name>` (FR-14.22, P39): a person read back, or changed by command.
// With `--project`, `show` also lists what a run there loads and what it opens on demand.
import { readLanes } from '../lanes/lanes-file.js';
import { fallbackOption, asPartKeys } from '../lanes/fallback-option.js';
import { askedFor, fallbackLine } from '../lanes/fallback-words.js';
import { uselessList } from '../lanes/fallback.js';
import { readPickFacts } from '../lanes/pick.js';
import path from 'node:path';
import { currentPart } from '../agents/change-part.js';
import { agentDir, settingsPath, SETTINGS_FILES } from '../agents/files.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeRecorded } from '../history/recorder.js';
import {
  addPersonProject,
  removePersonProject,
  setPersonEverywhere,
  type PersonChange,
} from '../agents/person-projects.js';
import { plainRules, ruleItems } from '../agents/rules-text.js';
import { assertProject, fixedLane, shownRules, shownRulesLines } from '../context/show.js';
import { UsageError } from '../errors.js';
import { formatTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import { holds } from '../grants/grants.js';
import { EFFORTS } from '../lanes/effort.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { ownSetupSaid, ownSetupSaying } from '../own/setting.js';
import { paidUseSaid } from '../quota/paid.js';
import type { CommandSpec, Context } from './context.js';
import { collect, effortOption } from './create.js';
import { guardedLoader, redactionNotices, withLedger } from './open.js';
import { changeOwnSetup, OWN_SETUP_HELP } from './own-option.js';
import { runPartChange } from './part-change.js';
import { withReadLedger } from './read-ledger.js';
import { asFileText, textOptions } from './text-option.js';

/** Runs one change and prints what it did. */
async function change(
  ctx: Context,
  fn: (ledger: Ledger) => Promise<PersonChange>,
  done: string,
): Promise<void> {
  const result = await withLedger(ctx, fn, { record: true, poke: true });
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        person: result.person,
        projects: result.projects,
        everywhere: result.everywhere,
        changed: result.changed,
        ...(result.already ? { already: result.already } : {}),
      })}\n`,
    );
    return;
  }
  const where = result.everywhere
    ? `every project${result.projects.length > 0 ? ` (its own: ${result.projects.join(', ')})` : ''}`
    : result.projects.join(', ');
  const lines = [
    result.already ?? done,
    `${result.person} works in ${where}`,
    ...result.changed.map((file) => `  changed ${file}`),
  ];
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  for (const line of redactionNotices(result.recorded)) ctx.io.stderr(`${line}\n`);
}

const addProjectCommand: CommandSpec = {
  name: 'add-project',
  summary: 'hire a person into one more project',
  needsHome: true,
  configure(command) {
    command.argument('<name>', 'the person').argument('<project>', 'the project');
  },
  async run(ctx, args) {
    const [name, project] = [String(args[0]), String(args[1])];
    await change(
      ctx,
      (ledger) => addPersonProject(ledger, ctx.home.dir, name, project),
      `${name} now works in ${project}`,
    );
  },
};

const removeProjectCommand: CommandSpec = {
  name: 'remove-project',
  summary: 'take a person out of a project (its files there stay in file history)',
  needsHome: true,
  configure(command) {
    command.argument('<name>', 'the person').argument('<project>', 'the project');
  },
  async run(ctx, args) {
    const [name, project] = [String(args[0]), String(args[1])];
    await change(
      ctx,
      (ledger) => removePersonProject(ledger, ctx.home.dir, name, project),
      `${name} no longer works in ${project}`,
    );
  },
};

const everywhereCommand: CommandSpec = {
  name: 'everywhere',
  summary: 'let a person work in every project, or only in its own',
  needsHome: true,
  configure(command) {
    command.argument('<name>', 'the person').argument('<on|off>', 'on or off');
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const said = String(args[1]).toLowerCase();
    if (said !== 'on' && said !== 'off') {
      throw new UsageError(`"${String(args[1])}" isn't on or off`);
    }
    await change(
      ctx,
      (ledger) => setPersonEverywhere(ledger, ctx.home.dir, name, said === 'on'),
      said === 'on' ? `${name} now works everywhere` : `${name} now works only in its projects`,
    );
  },
};

/** What is named to take over, as `person show` says it. */
function fallbackShown(p: { fallbacks?: string[]; fallback?: string | string[] | null }): string {
  if (typeof p.fallback === 'string') {
    return p.fallback === 'none' ? 'none (it waits)' : `the group ${p.fallback}`;
  }
  const named = p.fallback ?? p.fallbacks ?? [];
  return named.join(', ') || 'none named (any equal model)';
}

/** A block of text indented under its title, or `title: (none)`. */
export function textBlock(title: string, text: string | undefined): string[] {
  if (text === undefined || text.trim() === '') return [`${title}: (none)`];
  const lines = text.replace(/\r\n/g, '\n').trimEnd().split('\n');
  return [`${title}:`, ...lines.map((line) => (line === '' ? '' : `  ${line}`))];
}

/** A limits table as `key = value` items. */
export function limitsText(limits: Readonly<Record<string, unknown>> | undefined): string {
  const entries = Object.entries(limits ?? {});
  if (entries.length === 0) return 'none';
  return entries
    .map(([key, value]) => `${key} = ${formatTomlValue(value as TomlEditValue)}`)
    .join(', ');
}

const showCommand: CommandSpec = {
  name: 'show',
  summary:
    'show a person: its lane, effort, abilities, projects, limits, grants, person.md and rules, and what reaches it in a project',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command
      .argument('<name>', 'the person')
      .option('--project <name>', 'also list the files and abilities a run in this project gets');
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const project = options.project as string | undefined;
    const { part, grants, shown } = await withReadLedger(ctx, async (ledger) => {
      if (project !== undefined) await assertProject(ledger, project);
      const found = await currentPart(ctx.home.dir, ledger, 'person', name);
      const row = (await ledger.agent(name))!;
      const own = (await holds(ledger, row.ref)).own;
      if (project === undefined) return { part: found, grants: own };
      const rules = await shownRules(
        ledger,
        guardedLoader(ctx, ledger),
        ctx.home.dir,
        { kind: 'person', name, abilities: found.value.abilities ?? [] },
        project,
        await fixedLane(ctx.home.dir, found.value.lane),
      );
      return { part: found, grants: own, shown: rules };
    });
    const paidUse = await paidUseSaid(
      path.join(agentDir(ctx.home.dir, 'person', name), SETTINGS_FILES.person),
    );
    const ownSetup = await ownSetupSaid(
      path.join(agentDir(ctx.home.dir, 'person', name), SETTINGS_FILES.person),
    );
    const p = part.value;
    const settings = await ctx.settings();
    const models = await withReadLedger(ctx, async (ledger) => {
      const facts = await readPickFacts(ledger, ctx.home.dir);
      const { asked, limits } = await askedFor({ ledger, home: ctx.home.dir, settings }, facts, {
        agent: `person:${name}`,
        lane: p.lane,
        project,
      });
      return fallbackLine(facts, asked, limits);
    });
    const rules = ruleItems(p.rules ?? '');
    const plain = plainRules(p.rules ?? '');
    if (ctx.json) {
      const held = grants.map((one) => ({ kind: one.kind, name: one.name }));
      const more = shown ? { context: shown } : {};
      ctx.io.stdout(
        `${JSON.stringify({ ...p, ...(paidUse === undefined ? {} : { paid_use: paidUse }), ...(ownSetup === undefined ? {} : { own_setup: ownSetup }), models, ruleList: rules, plainRules: plain, grants: held, ...more })}\n`,
      );
      return;
    }
    const where =
      p.everywhere === true ? 'every project' : (p.projects ?? []).join(', ') || 'no project';
    const lines = [
      `person ${name}`,
      `  lane: ${p.lane}`,
      `  effort: ${p.effort ?? '(the default)'}`,
      `  fallbacks: ${fallbackShown(p)}`,
      `  models: ${models}`,
      `  abilities: ${(p.abilities ?? []).join(', ') || 'none'}`,
      `  tools: ${p.tools ?? '(the default)'}`,
      `  paid use: ${paidUse === undefined ? '(the default)' : paidUse ? 'allowed' : 'not allowed'}`,
      `  own setup: ${ownSetup === undefined ? '(the default)' : ownSetupSaying(ownSetup)}`,
      `  works in: ${where}`,
      `  limits: ${limitsText(p.limits)}`,
      `  grants: ${grants.map((one) => `${one.kind} ${one.name}`).join(', ') || 'none'}`,
      ...textBlock('person.md', p.text),
      ...(rules.length + plain.length === 0
        ? ['rules: (none)']
        : [
            'rules:',
            ...rules.map((rule, at) => `  ${at + 1}. ${rule}`),
            ...plain.map((one) => `  ${one}`),
          ]),
      ...(shown ? shownRulesLines(shown) : []),
      `change it with \`${COMMAND} person set ${name} …\` or \`${COMMAND} rule add|rm ${name} …\``,
    ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  },
};

/** `person set --paid-use`: yours only, written into its person.toml. */
async function changePaidUse(ctx: Context, name: string, paidUse: boolean): Promise<void> {
  const recorded = await withLedger(ctx, async (ledger) => {
    ledger.onlyYou('person set --paid-use');
    await currentPart(ctx.home.dir, ledger, 'person', name);
    return writeRecorded(ledger, ctx.home.dir, async () => {
      const file = path.join(agentDir(ctx.home.dir, 'person', name), SETTINGS_FILES.person);
      await editTomlFile(file, [{ path: ['paid_use'], value: paidUse }]);
      return [settingsPath('person', name)];
    });
  });
  ctx.io.stdout(`${name}: paid use ${paidUse ? 'allowed' : 'not allowed'}\n`);
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}

const setCommand: CommandSpec = {
  name: 'set',
  summary: "change a person's lane, effort, fallbacks, abilities, tools, person.md or rules",
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'the person')
      .option('--lane <lane>', 'its usual model, e.g. claude-code/sonnet')
      .option(
        '--effort <level>',
        `how hard it thinks unless a job says otherwise: ${EFFORTS.join(', ')}`,
      )
      .option('--no-effort', 'the default effort')
      .option(
        '--fallback <what>',
        'what takes over when its model can\'t be used: models in order (repeatable; replaces the list), a group, or "none" to wait',
        collect,
      )
      .option('--no-fallbacks', 'nothing named: any equal model takes over')
      .option('--ability <name>', 'an ability it has (repeatable; replaces the list)', collect)
      .option('--no-abilities', 'no abilities')
      .option('--tools <level>', 'the tool level of its runs: none, read, edit, shell or full')
      .option('--paid-use', 'its runs may go on for money once a plan is used up (only you)')
      .option('--no-paid-use', 'its runs never go on for money')
      .option('--own-setup <what>', OWN_SETUP_HELP, collect)
      .option('--about <text>', 'what it is and does, its whole person.md; - reads stdin')
      .option(
        '--rules <text>',
        `its whole rules.md; - reads stdin (one rule at a time: \`${COMMAND} rule add\`)`,
      );
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const texts = await textOptions(ctx, options, { about: '--about', rules: '--rules' });
    const fallbacks = options.fallback as string[] | undefined;
    const abilities = options.ability as string[] | undefined;
    const effort = effortOption(options.effort);
    const asked =
      typeof options.lane === 'string' ||
      effort !== undefined ||
      fallbacks !== undefined ||
      options.fallbacks === false ||
      abilities !== undefined ||
      options.abilities === false ||
      typeof options.tools === 'string' ||
      typeof options.paidUse === 'boolean' ||
      options.ownSetup !== undefined ||
      Object.keys(texts).length > 0;
    if (!asked) {
      throw new UsageError('say what to change', {
        fix: `e.g. \`${COMMAND} person set ${name} --lane claude-code/haiku\`; \`${COMMAND} person set --help\` lists the options`,
      });
    }
    const ownSetup = options.ownSetup as string[] | undefined;
    if (ownSetup !== undefined) await changeOwnSetup(ctx, 'person', name, ownSetup);
    if (ownSetup !== undefined || typeof options.paidUse === 'boolean') {
      if (typeof options.paidUse === 'boolean') await changePaidUse(ctx, name, options.paidUse);
      const others =
        typeof options.lane === 'string' ||
        effort !== undefined ||
        fallbacks !== undefined ||
        options.fallbacks === false ||
        abilities !== undefined ||
        options.abilities === false ||
        typeof options.tools === 'string' ||
        Object.keys(texts).length > 0;
      if (!others) return;
    }
    const takes =
      fallbacks === undefined
        ? undefined
        : asPartKeys(
            fallbackOption(
              (await readLanes(ctx.home.dir)).file,
              (await ctx.settings()).similar,
              fallbacks,
            ),
          );
    let useless: string | undefined;
    const lanes = (await readLanes(ctx.home.dir)).file;
    await runPartChange(ctx, 'person', name, `person set ${name}`, (p) => {
      if (typeof options.lane === 'string') p.lane = options.lane;
      if (effort !== undefined) p.effort = effort;
      if (takes !== undefined) {
        p.fallbacks = takes.fallbacks;
        p.fallback = takes.fallback;
        useless = uselessList(lanes, p.lane, takes.fallbacks);
      } else if (options.fallbacks === false) {
        p.fallbacks = [];
        p.fallback = null;
      }
      if (abilities !== undefined) p.abilities = abilities;
      else if (options.abilities === false) p.abilities = [];
      if (typeof options.tools === 'string') p.tools = options.tools as typeof p.tools;
      if (texts.about !== undefined) p.text = asFileText(texts.about);
      if (texts.rules !== undefined) p.rules = asFileText(texts.rules);
    });
    if (useless !== undefined) ctx.io.stderr(`note: ${name}: ${useless}\n`);
  },
};

export const personCommand: CommandSpec = {
  name: 'person',
  summary: 'show or change a person, and which projects it works in',
  needsHome: true,
  subcommands: [
    showCommand,
    setCommand,
    addProjectCommand,
    removeProjectCommand,
    everywhereCommand,
  ],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} person show|set <name>\`, \`${COMMAND} person add-project|remove-project <name> <project>\` or \`${COMMAND} person everywhere <name> on|off\``,
    });
  },
};
