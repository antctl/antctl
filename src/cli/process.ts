// `antctl process show|set <name>` (FR-14.24, P39): a process read back, or changed by command, so
// nobody writes a file for it. A change goes through the fleet's checks, rights and recording.
// `show` also lists what a run of it loads and what it opens on demand, in its own project or the
// one `--project` names.
import { changeOwnSetup, OWN_SETUP_HELP } from './own-option.js';
import { fallbackOption } from '../lanes/fallback-option.js';
import { readLanes } from '../lanes/lanes-file.js';
import { currentPart } from '../agents/change-part.js';
import { GLOBAL_SCOPE } from '../agents/files.js';
import { assertProject, fixedLane, shownRules, shownRulesLines } from '../context/show.js';
import { UsageError } from '../errors.js';
import { EFFORTS } from '../lanes/effort.js';
import { COMMAND } from '../name.js';
import type { CommandSpec } from './context.js';
import { collect, effortOption } from './create.js';
import { guardedLoader } from './open.js';
import { runPartChange } from './part-change.js';
import { limitsText, textBlock } from './person.js';
import { withReadLedger } from './read-ledger.js';
import { asFileText, textOptions } from './text-option.js';

const showCommand: CommandSpec = {
  name: 'show',
  summary:
    'show a process: who it reports to, when it runs, its lane and effort, its process.md and what reaches it',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command
      .argument('<name>', 'the process')
      .option('--project <name>', "list what a run in this project gets, not in the process's own");
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const asked = options.project as string | undefined;
    const { part, shown } = await withReadLedger(ctx, async (ledger) => {
      if (asked !== undefined) await assertProject(ledger, asked);
      const found = await currentPart(ctx.home.dir, ledger, 'process', name);
      const { scope, lane, abilities } = found.value;
      const own = scope === GLOBAL_SCOPE ? undefined : scope;
      const rules = await shownRules(
        ledger,
        guardedLoader(ctx, ledger),
        ctx.home.dir,
        { kind: 'process', name, abilities: abilities ?? [] },
        asked ?? own,
        await fixedLane(ctx.home.dir, lane),
      );
      return { part: found, shown: rules };
    });
    const p = part.value;
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify({ ...p, context: shown })}\n`);
      return;
    }
    const when = [
      ...(p.schedule !== undefined ? [`schedule ${p.schedule}`] : []),
      ...(p.events ?? []).map((event) => `event ${event}`),
      ...(p.messages === true ? ['a message to it'] : []),
    ];
    const lines = [
      `process ${name}`,
      ...(p.fallback ? [`  fallback: ${[p.fallback].flat().join(', ')}`] : []),
      `  reports to: ${p.reportTo}`,
      `  mode: ${p.mode ?? 'once'}`,
      `  runs on: ${when.join(', ') || 'nothing yet'}`,
      `  lane: ${p.lane ?? (p.tier !== undefined ? `the cheapest ready ${p.tier} lane` : '(the default)')}`,
      `  effort: ${p.effort ?? '(the default)'}`,
      `  abilities: ${(p.abilities ?? []).join(', ') || 'none'}`,
      `  scope: ${p.scope ?? 'global'}`,
      ...(p.skipIf !== undefined ? [`  skips a firing when: ${p.skipIf}`] : []),
      `  limits: ${limitsText(p.limits)}`,
      ...textBlock('process.md', p.text),
      ...shownRulesLines(shown),
      `change it with \`${COMMAND} process set ${name} …\``,
    ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  },
};

const setCommand: CommandSpec = {
  name: 'set',
  summary:
    "change a process's reports, mode, schedule, events, lane, effort, abilities or process.md",
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'the process')
      .option('--report-to <you|person>', 'who gets its reports and assigns its tasks')
      .option('--mode <once|ongoing>', 'a one-time job, or one woken by each firing')
      .option('--schedule <cron>', 'five-field cron in local time, e.g. "0 7 * * 1-5"')
      .option('--event <type>', 'an event that fires it (repeatable; replaces the list)', collect)
      .option('--no-events', 'no events')
      .option('--messages <on|off>', 'whether a message to it fires it')
      .option('--lane <lane>', 'the lane it runs on')
      .option('--tier <tier>', 'or the tier whose cheapest ready lane it runs on')
      .option('--effort <level>', `how hard it thinks: ${EFFORTS.join(', ')}`)
      .option('--no-effort', 'the default effort')
      .option('--ability <name>', 'an ability it has (repeatable; replaces the list)', collect)
      .option('--no-abilities', 'no abilities')
      .option(
        '--fallback <what>',
        'what takes over when its model can\'t be used: models (repeatable), a group or "none"',
        collect,
      )
      .option('--no-fallbacks', 'nothing named: any equal model takes over')
      .option('--own-setup <what>', OWN_SETUP_HELP, collect)
      .option('--about <text>', 'what it does, step by step, its whole process.md; - reads stdin');
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const { about } = await textOptions(ctx, options, { about: '--about' });
    const text = (key: string): string | undefined =>
      typeof options[key] === 'string' ? (options[key] as string) : undefined;
    const messages = text('messages')?.toLowerCase();
    if (messages !== undefined && messages !== 'on' && messages !== 'off') {
      throw new UsageError(`--messages "${messages}" isn't on or off`);
    }
    const events = options.event as string[] | undefined;
    const abilities = options.ability as string[] | undefined;
    const effort = effortOption(options.effort);
    const typed = options.fallback as string[] | undefined;
    const value = typed
      ? fallbackOption((await readLanes(ctx.home.dir)).file, (await ctx.settings()).similar, typed)
      : undefined;
    const ownSetup = options.ownSetup as string[] | undefined;
    const asked =
      ownSetup !== undefined ||
      typed !== undefined ||
      options.fallbacks === false ||
      effort !== undefined ||
      ['reportTo', 'mode', 'schedule', 'lane', 'tier'].some((key) => text(key) !== undefined) ||
      events !== undefined ||
      options.events === false ||
      messages !== undefined ||
      abilities !== undefined ||
      options.abilities === false ||
      about !== undefined;
    if (!asked) {
      throw new UsageError('say what to change', {
        fix: `e.g. \`${COMMAND} process set ${name} --schedule "0 6 * * *"\`; \`${COMMAND} process set --help\` lists the options`,
      });
    }
    if (ownSetup !== undefined) {
      await changeOwnSetup(ctx, 'process', name, ownSetup);
      const others = Object.keys(options).some(
        (key) => key !== 'ownSetup' && ![undefined, true].includes(options[key] as boolean),
      );
      if (!others && about === undefined) return;
    }
    await runPartChange(ctx, 'process', name, `process set ${name}`, (p) => {
      if (text('reportTo') !== undefined) p.reportTo = text('reportTo')!;
      if (text('mode') !== undefined) p.mode = text('mode')!;
      if (text('schedule') !== undefined) p.schedule = text('schedule')!;
      if (events !== undefined) p.events = events;
      else if (options.events === false) p.events = [];
      if (messages !== undefined) p.messages = messages === 'on';
      if (text('lane') !== undefined) p.lane = text('lane')!;
      if (text('tier') !== undefined) p.tier = text('tier')!;
      if (effort !== undefined) p.effort = effort;
      if (value !== undefined) p.fallback = typeof value === 'string' ? value : [...value];
      else if (options.fallbacks === false) p.fallback = null;
      if (abilities !== undefined) p.abilities = abilities;
      else if (options.abilities === false) p.abilities = [];
      if (about !== undefined) p.text = asFileText(about);
    });
  },
};

export const processCommand: CommandSpec = {
  name: 'process',
  summary: 'show or change a process',
  needsHome: true,
  subcommands: [showCommand, setCommand],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} process show <name>\` or \`${COMMAND} process set <name> …\``,
    });
  },
};
