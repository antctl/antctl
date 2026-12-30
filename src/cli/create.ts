import { existsSync, readdirSync } from 'node:fs';
import { fallbackOption, asPartKeys } from '../lanes/fallback-option.js';
import { uselessList } from '../lanes/fallback.js';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { BUILT_IN_DIR } from '../mods/loader.js';
import { createPerson, createProcess, type Created } from '../agents/create.js';
import { UsageError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { checkFlow, passedByHelper, summary } from '../flows/check.js';
import {
  countsText,
  findingLines,
  flowName,
  flowRel,
  knownActors,
  readFileOrStdin,
} from '../flows/load.js';
import { parseFlow } from '../flows/parse.js';
import { checkScript, formOf, headerOf } from '../flows/script/header.js';
import { flowVersionHash } from '../flows/version.js';
import { flowSchedule } from '../flows/when.js';
import { writeRecorded } from '../history/recorder.js';
import type { CreationGrants } from '../grants/change.js';
import { parseToml } from '../files/toml.js';
import { EFFORTS, isEffort, type Effort } from '../lanes/effort.js';
import { readLanes } from '../lanes/lanes-file.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { toolCommand } from './create-tool.js';
import { guardedLoader, redactionNotices, withLedger } from './open.js';
import { setupPath } from '../files/setup-path.js';
import { asFileText, textOptions } from './text-option.js';

/** `--files` checked: a folder of content from the colony, an example or a temporary folder. */
function filesOption(
  ctx: Context,
  options: Record<string, unknown>,
  command: string,
): string | undefined {
  return typeof options.files === 'string'
    ? setupPath(ctx, options.files, `${COMMAND} create ${command} --files`)
    : undefined;
}

/** Commander's collector for an option given more than once. */
export function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** `--effort <level>` as its level, null for `--no-effort`, undefined when neither was given. */
export function effortOption(value: unknown): Effort | null | undefined {
  if (value === false) return null;
  if (typeof value !== 'string') return undefined;
  if (isEffort(value)) return value;
  throw new UsageError(`"${value}" isn't an effort`, { fix: `use one of ${EFFORTS.join(', ')}` });
}

/** The effort given to a new person or process. */
function ownEffort(options: Record<string, unknown>): { effort?: Effort } {
  const effort = effortOption(options.effort);
  return effort ? { effort } : {};
}

/** `key=value` pairs; a value reads as TOML when it can (a number, true, a list), else as text. */
export function keyValues(pairs: readonly string[], option: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const key = at < 0 ? '' : pair.slice(0, at).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      throw new UsageError(`${option} ${pair} isn't key=value`, {
        fix: `e.g. ${option} folder=C:/work`,
      });
    }
    out[key] = plainValue(pair.slice(at + 1).trim());
  }
  return out;
}

/** A value typed on the command line: TOML when it parses as one, else the text itself. */
export function plainValue(text: string): unknown {
  try {
    return parseToml(`v = ${text}`, 'the command line').v;
  } catch {
    return text;
  }
}

/** The grants asked for with `--credential`, `--site` and `--as`. */
function grantOptions(options: Record<string, unknown>): CreationGrants {
  return {
    credentials: (options.credential as string[] | undefined) ?? [],
    sites: (options.site as string[] | undefined) ?? [],
    ...(typeof options.as === 'string' ? { as: options.as } : {}),
  };
}

function printCreated(ctx: Context, what: string, created: Created): void {
  const lines = [
    ...(created.project
      ? [
          `added project ${created.project.project.name} (${created.project.project.path ?? ''}), the folder it was created in`,
        ]
      : []),
    `created ${what} ${created.agent.name} (creator: ${created.agent.creator}), in ${created.dir}:`,
    ...created.wrote.map((file) => `  wrote ${file}`),
    ...created.folders.map((folder) => `  made ${folder}/`),
    ...(created.copied
      ? [
          `copied from example ${created.copied.from}; from now on it's yours to change`,
          ...created.copied.parts.map(
            (part) =>
              `  the example also brings ${part}/: copy that folder into your colony's ${part.split('/')[0]}/ to use it`,
          ),
        ]
      : []),
  ];
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  for (const line of redactionNotices(created.recorded)) ctx.io.stderr(`${line}\n`);
}

/**
 * The built-in abilities' names, for `create person --help` (P30 point 3): the built folder's, else
 * the source's when running from it. Yours are in `mods --index`.
 */
function abilityNames(): string[] {
  for (const dir of [
    path.join(BUILT_IN_DIR, 'abilities'),
    path.join(APP_DIR, 'src', 'parts', 'abilities'),
  ]) {
    try {
      const names = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      if (names.length > 0) return names;
    } catch {
      // Not there: try the next one.
    }
  }
  return [];
}

/** The ability that lets a person write lessons and read them again. */
const LEARNING = 'learning';

const personCommand: CommandSpec = {
  name: 'person',
  summary: 'write a ready person; no model call',
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'its name: lowercase letters, digits and "-"')
      .requiredOption('--lane <lane>', 'its usual model, e.g. claude-code/sonnet')
      .option(
        '--effort <level>',
        `how hard it thinks unless a job says otherwise: ${EFFORTS.join(', ')}`,
      )
      .option(
        '--fallback <what>',
        'only when you want it: models to take over, in order (repeatable), a group, or "none"; unset, any equal model',
        collect,
      )
      .option(
        '--ability <name>',
        'an ability it has (repeatable); the names are listed below',
        collect,
      )
      .option(
        '--project <name>',
        "a project it works in (repeatable); the current folder's by default",
        collect,
      )
      .option('--everywhere', 'it works in every project')
      .option('--about <text>', 'what it is and does, its person.md; - reads stdin')
      .option('--rules <text>', 'its rules, its rules.md; - reads stdin')
      .option(
        '--files <folder>',
        'or a folder with its content (person.md, rules.md, knowledge/, memory/, procedures/, projects/), from your colony or an example',
      )
      .option('--credential <name>', 'a credential it holds (repeatable)', collect)
      .option('--site <host>', "a site's login it holds (repeatable)", collect)
      .option('--limit <key=value>', 'a limit on it, e.g. max_effort=high (repeatable)', collect)
      .addHelpText(
        'after',
        `\nAbilities for --ability: ${abilityNames().join(', ') || 'none'}\n\`${COMMAND} mods --index\` lists them with what each does, yours too.`,
      );
  },
  async run(ctx, args, options) {
    const { file: lanes } = await readLanes(ctx.home.dir);
    const files = filesOption(ctx, options, 'person');
    const texts = await textOptions(ctx, options, { about: '--about', rules: '--rules' });
    if (files !== undefined && Object.keys(texts).length > 0) {
      throw new UsageError('give its content as --about and --rules, or as --files, not both');
    }
    const typed = (options.fallback as string[] | undefined) ?? [];
    const takes =
      typed.length === 0
        ? undefined
        : asPartKeys(fallbackOption(lanes, (await ctx.settings()).similar, typed));
    const created = await withLedger(ctx, (ledger) =>
      createPerson(
        { home: ctx.home.dir, lanes, loader: guardedLoader(ctx, ledger), ledger },
        {
          name: String(args[0]),
          lane: String(options.lane),
          ...ownEffort(options),
          fallbacks: takes?.fallbacks ?? [],
          ...(takes?.fallback ? { fallback: takes.fallback } : {}),
          abilities: (options.ability as string[] | undefined) ?? [],
          projects: (options.project as string[] | undefined) ?? [],
          everywhere: options.everywhere === true,
          folder: ctx.io.cwd,
          limits: keyValues((options.limit as string[] | undefined) ?? [], '--limit'),
          grants: grantOptions(options),
          ...(files !== undefined ? { files } : {}),
          ...(Object.keys(texts).length > 0
            ? {
                texts: {
                  ...(texts.about !== undefined ? { 'person.md': asFileText(texts.about) } : {}),
                  ...(texts.rules !== undefined ? { 'rules.md': asFileText(texts.rules) } : {}),
                },
              }
            : {}),
        },
      ),
    );
    printCreated(ctx, 'person', created);
    const useless = uselessList(lanes, String(options.lane), takes?.fallbacks ?? []);
    if (useless !== undefined) ctx.io.stderr(`note: ${created.agent.name}: ${useless}\n`);
    // Abilities are given, never preset, so it's said rather than added (FR-14.06).
    const abilities = (options.ability as string[] | undefined) ?? [];
    if (!abilities.includes(LEARNING)) {
      const all = [...abilities, LEARNING].map((one) => `--ability ${one}`).join(' ');
      ctx.io.stdout(
        `${created.agent.name} remembers nothing between jobs; to let it learn: \`${COMMAND} person set ${created.agent.name} ${all}\`\n`,
      );
    }
  },
};

const processCommand: CommandSpec = {
  name: 'process',
  summary: 'write a ready process; no model call',
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'its name: lowercase letters, digits and "-"')
      .requiredOption('--report-to <you|person>', 'who gets its reports and assigns its tasks')
      .option('--about <text>', 'what it does, step by step: its process.md; - reads stdin')
      .option('--files <folder>', 'or a folder with its process.md, from your colony or an example')
      .option('--mode <once|ongoing>', 'a one-time job, or one woken by each firing', 'once')
      .option('--schedule <cron>', 'five-field cron in local time, e.g. "0 7 * * 1-5"')
      .option('--event <type>', 'an event that fires it (repeatable)', collect)
      .option('--messages', 'a message to it fires it')
      .option('--lane <lane>', 'the lane it runs on')
      .option('--tier <tier>', 'or the tier whose cheapest ready lane it runs on')
      .option('--effort <level>', `how hard it thinks: ${EFFORTS.join(', ')}`)
      .option('--ability <name>', 'an ability it has (repeatable)', collect)
      .option('--scope <global|project>', 'global, or one project', 'global')
      .option('--skip-if <check>', 'a check that skips a firing with nothing to do')
      .option('--skip-arg <key=value>', 'a value handed to the check (repeatable)', collect)
      .option('--credential <name>', 'a credential it holds (repeatable)', collect)
      .option('--site <host>', "a site's login it holds (repeatable)", collect)
      .option('--as <person>', 'the person it runs as')
      .option('--limit <key=value>', 'a limit on it, e.g. max_effort=high (repeatable)', collect);
  },
  async run(ctx, args, options) {
    const { file: lanes } = await readLanes(ctx.home.dir);
    const text = (key: string): string | undefined =>
      typeof options[key] === 'string' ? (options[key] as string) : undefined;
    const files = filesOption(ctx, options, 'process');
    const { about } = await textOptions(ctx, options, { about: '--about' });
    if ((files === undefined) === (about === undefined)) {
      throw new UsageError('give its process.md as --about "<text>" (- for stdin), or as --files', {
        fix: `e.g. ${COMMAND} create process nightly --report-to you --schedule "0 6 * * *" --about "Check the build; report what broke."`,
      });
    }
    const created = await withLedger(ctx, (ledger) =>
      createProcess(
        { home: ctx.home.dir, lanes, loader: guardedLoader(ctx, ledger), ledger },
        {
          name: String(args[0]),
          reportTo: String(options.reportTo),
          mode: (text('mode') ?? 'once') as 'once',
          ...ownEffort(options),
          events: (options.event as string[] | undefined) ?? [],
          messages: options.messages === true,
          abilities: (options.ability as string[] | undefined) ?? [],
          scope: text('scope') ?? 'global',
          skipArgs: keyValues((options.skipArg as string[] | undefined) ?? [], '--skip-arg'),
          limits: keyValues((options.limit as string[] | undefined) ?? [], '--limit'),
          grants: grantOptions(options),
          ...Object.fromEntries(
            (
              [
                ['schedule', text('schedule')],
                ['lane', text('lane')],
                ['tier', text('tier')],
                ['skipIf', text('skipIf')],
                ['files', files],
                ['text', about === undefined ? undefined : asFileText(about)],
              ] as const
            ).filter(([, value]) => value !== undefined),
          ),
        },
      ),
    );
    printCreated(ctx, 'process', created);
  },
};

const flowCommand: CommandSpec = {
  name: 'flow',
  summary: 'save a flow from a file, checked; no model call',
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'its name: lowercase letters, digits and "-"')
      .requiredOption('-f, --file <file>', 'the flow file to save; - reads stdin');
  },
  async run(ctx, args, options) {
    const name = flowName(String(args[0]));
    const from = await readFileOrStdin(ctx, String(options.file));
    const form = formOf(from.source);
    const rel = flowRel(name, form);
    const target = path.join(ctx.home.dir, rel);
    const other = flowRel(name, form === 'script' ? 'steps' : 'script');
    // One name is one flow: written the other way, the earlier file goes; file history keeps it.
    const instead = existsSync(path.join(ctx.home.dir, other));
    const replaced = instead || existsSync(target);
    const { findings, recorded } = await withLedger(ctx, async (ledger) => {
      const known = await knownActors(ctx, ledger);
      const found =
        form === 'script'
          ? checkScript(from.source, `${name}.js`, known)
          : checkFlow(parseFlow(from.source, from.origin), known);
      // The source text as given, so its comments stay; file history keeps any flow it replaces.
      const written = await writeRecorded(ledger, ctx.home.dir, async () => {
        await writeTextFile(target, from.source);
        if (instead) await rm(path.join(ctx.home.dir, other), { force: true });
        return instead ? [rel, other] : [rel];
      });
      // Its version is recorded at once, so a start finds it and a later edit is a new one.
      await ledger.recordFlowVersion(
        name,
        flowVersionHash(from.source),
        from.source,
        summary(found).errors === 0,
      );
      return { findings: found, recorded: written };
    });
    const counts = summary(findings);
    const scheduled =
      form === 'script'
        ? headerOf(from.source).header.starts !== undefined
        : flowSchedule(parseFlow(from.source, from.origin).flow['when']) !== undefined;
    // The background helper passes over some errors, so its schedule starts such a flow all the same.
    const goesOn = scheduled && passedByHelper(findings).length === counts.errors;
    const refused = goesOn
      ? 'its schedule starts it all the same; a start by hand refuses it until the errors are fixed'
      : 'a start refuses it until the errors are fixed';
    if (ctx.json) {
      ctx.io.stdout(
        `${JSON.stringify({ flow: name, path: rel, replaced, ...counts, findings })}\n`,
      );
    } else {
      const lines = [
        replaced
          ? `replaced flow ${name} in ${rel}; file history keeps the old one`
          : `created flow ${name} in ${rel}`,
        ...findingLines(findings),
        `${countsText(counts)}${counts.errors > 0 ? `; it's saved, and ${refused}` : ''}`,
      ];
      ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
    }
    for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
  },
};

// `antctl create person|process <name>` (P05 phase 3; FR-14.06, FR-14.07, FR-01.01, FR-01.07):
// writes a ready folder from its options and a folder of content, records who created it, and
// prints what it wrote. No model call and no modification host.
export const createCommand: CommandSpec = {
  name: 'create',
  summary: "create a person, a process (a job that runs on its own), a flow or a tool's adapter",
  needsHome: true,
  subcommands: [personCommand, processCommand, flowCommand, toolCommand],
  run() {
    throw new UsageError('say what to create', {
      fix: `use \`${COMMAND} create person <name>\`, \`${COMMAND} create process <name>\`, \`${COMMAND} create flow <name> -f <file>\` or \`${COMMAND} create tool <name>\``,
    });
  },
};
