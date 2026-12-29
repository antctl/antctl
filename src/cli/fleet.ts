// `antctl fleet apply -f <file|-> [--dry-run]` and `fleet save <name> [-o <file>]` (P24 points 11 to
// 13): a whole fleet as one file. Apply checks everything and writes all of it or none; `--dry-run`
// shows the fleet in words and writes nothing. Save reads your colony back into one file.
import { setupPath } from '../files/setup-path.js';
import { AppError, EXIT, QuietExit, RefusedError, UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import {
  applyFleet,
  planFleet,
  planJson,
  planLines,
  type FleetApplied,
  type FleetEnv,
  type FleetPlan,
} from '../fleets/apply.js';
import { parseFleet } from '../fleets/file.js';
import {
  applyLines,
  fleetHash,
  harmLines,
  harmShown,
  isLink,
  readLink,
  toldLines,
} from '../fleets/link.js';
import { buildFleet, saveFleet } from '../fleets/save.js';
import { readLanes } from '../lanes/lanes-file.js';
import { COMMAND } from '../name.js';
import { confirmChange } from './confirm.js';
import type { CommandSpec, Context } from './context.js';
import {
  guardedLoader,
  hiddenNote,
  redactionNotices,
  storedValuesToSend,
  withLedger,
} from './open.js';
import type { Ledger } from '../ledger/ledger.js';
import { withReadLedger } from './read-ledger.js';
import { toolProgramNames } from './tools.js';

/** The fleet file's text and where it came from: a file, or stdin for `-`. */
async function readFleetSource(
  ctx: Context,
  file: string,
): Promise<{ text: string; origin: string }> {
  if (isLink(file)) return readLink(file, ctx.io.fetch);
  if (file === '-') {
    if (!ctx.io.readAll) throw new UsageError("this command can't read stdin here");
    return { text: await ctx.io.readAll(), origin: 'stdin' };
  }
  const resolved = setupPath(ctx, file, `${COMMAND} fleet apply -f`);
  return { text: await readTextFile(resolved), origin: resolved };
}

async function runApply(
  ctx: Context,
  options: { file?: string; dryRun?: boolean; hash?: string },
): Promise<void> {
  if (options.file === undefined) {
    throw new UsageError('give the fleet file', {
      fix: `\`${COMMAND} fleet apply -f <file>\`, or \`-f -\` for stdin`,
    });
  }
  const source = await readFleetSource(ctx, options.file);
  const link = isLink(options.file) ? options.file : undefined;
  const hash = fleetHash(source.text);
  if (link !== undefined && options.dryRun !== true) {
    // What was shown is what is written: the hash in the preview names that exact text.
    if (options.hash === undefined) {
      throw new UsageError('a fleet from a link is looked at first', {
        fix: `\`${COMMAND} fleet apply -f ${link} --dry-run\` shows it, with the command that applies it`,
      });
    }
  }
  if (options.hash !== undefined && options.hash.toLowerCase() !== hash) {
    throw new AppError('the fleet file is not the one that was shown: it changed since', {
      fix: `look at it again: \`${COMMAND} fleet apply -f ${options.file} --dry-run\``,
    });
  }
  const fleet = parseFleet(source.text, source.origin);
  const { file: lanes } = await readLanes(ctx.home.dir);
  const dryRun = options.dryRun === true;
  const apply = async (ledger: Ledger): Promise<{ plan: FleetPlan; applied?: FleetApplied }> => {
    if (link !== undefined && !dryRun && ledger.callerRun() !== undefined) {
      throw new RefusedError("an agent can't apply a fleet from a link", {
        fix: "that is the owner's to decide: ask them in a session",
      });
    }
    const env: FleetEnv = {
      home: ctx.home.dir,
      lanes,
      loader: guardedLoader(ctx, ledger),
      ledger,
      record: !dryRun,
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
    };
    const plan = await planFleet(env, fleet);
    if (dryRun || plan.errors > 0) return { plan };
    return { plan, applied: await applyFleet(env, plan) };
  };
  // A hand edit made before this change is recorded first; a dry run only reads.
  const done = dryRun
    ? await withReadLedger(ctx, apply)
    : await withLedger(ctx, apply, { record: true, snapshot: true });
  const { plan, applied } = done;
  const harm =
    link === undefined || !dryRun
      ? undefined
      : harmLines(fleet, plan, (await ctx.settings()).runs.tools);
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify(
        {
          ...planJson(plan),
          ...(harm ? { harm, told: toldLines(fleet).filter((line) => line !== ''), hash } : {}),
          dryRun,
          ...(applied
            ? { applied: { wrote: applied.wrote, limits: applied.limits } }
            : { applied: null }),
        },
        null,
        2,
      )}\n`,
    );
  } else if (applied === undefined) {
    const lines =
      harm === undefined || link === undefined
        ? planLines(plan)
        : [
            harm.length > 0
              ? 'what in it can do harm:'
              : 'nothing in it runs a command or starts by itself',
            ...harm.flatMap(harmShown).map(([head, text]) => head + text),
            '',
            ...planLines(plan),
            ...toldLines(fleet),
            ...(plan.errors === 0 ? applyLines(link, hash) : []),
          ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  } else {
    const lines = [
      ...applied.added.map((one) => `added ${one}`),
      ...applied.changed.map((one) => `changed ${one}`),
      ...applied.same.map((one) => `same ${one}`),
      ...applied.wrote.map((file) => `  wrote ${file}`),
      ...applied.limits.map((one) => `  changed limit ${one}`),
    ];
    const warnings = plan.findings.filter((finding) => finding.level === 'warning');
    for (const finding of warnings) {
      const at = finding.line === undefined ? '' : `, line ${finding.line}`;
      lines.push(`warning (${finding.section}${at}): ${finding.what}; ${finding.fix}`);
    }
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
    for (const line of redactionNotices(applied.recorded)) ctx.io.stderr(`${line}\n`);
  }
  // Exit non-zero only on errors; a dry run with none exits 0.
  if (plan.errors > 0) throw new QuietExit(EXIT.failed);
}

/** What to look at in a fleet to share before it is posted. */
function readFirst(read: readonly string[] | undefined): string[] {
  if (read === undefined) return [];
  return [
    `nothing was sent anywhere; read the file before you post it${read.length > 0 ? ', these lines first:' : ''}`,
    ...read.map((line) => `  ${line}`),
  ];
}

async function runSave(
  ctx: Context,
  name: string,
  options: { out?: string; share?: boolean },
): Promise<void> {
  const share = options.share ? { lanes: (await readLanes(ctx.home.dir)).file } : undefined;
  // `-o -` prints it: nothing is written anywhere.
  if (options.out === '-') {
    const built = await withReadLedger(ctx, async (ledger) => {
      if (share) await storedValuesToSend(ctx, ledger);
      return buildFleet({ home: ctx.home.dir, ledger, share }, name);
    });
    for (const line of readFirst(built.read)) ctx.io.stderr(`${line}\n`);
    const note = share ? hiddenNote(built.text) : undefined;
    if (note !== undefined) ctx.io.stderr(`${note}\n`);
    ctx.io.stdout(built.text.endsWith('\n') ? built.text : `${built.text}\n`);
    return;
  }
  const out =
    options.out === undefined
      ? undefined
      : setupPath(ctx, options.out, `${COMMAND} fleet save -o`, 'write');
  const saved = await withLedger(
    ctx,
    async (ledger) => {
      if (share) await storedValuesToSend(ctx, ledger);
      return saveFleet({ home: ctx.home.dir, ledger, share }, name, out);
    },
    { record: true },
  );
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify(
        {
          name,
          file: saved.file,
          ...saved.counts,
          notCaptured: saved.left,
          skipped: saved.skipped,
          ...(saved.read ? { readBeforePosting: saved.read } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const { persons, processes, flows, settings } = saved.counts;
    const lines = [
      `wrote ${saved.file}: ${persons} person(s), ${processes} process(es), ${flows} flow(s)${settings > 0 ? ', the settings that differ from the defaults' : ''}`,
      ...(saved.skipped.length > 0
        ? ['left out, they could not be read:', ...saved.skipped.map((line) => `  ${line}`)]
        : []),
      'not captured:',
      ...saved.left.map((line) => `  ${line}`),
      ...(saved.read
        ? readFirst(saved.read)
        : [`apply it with \`${COMMAND} fleet apply -f ${saved.file}\``]),
    ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  }
  const note = share ? hiddenNote(saved.text) : undefined;
  if (note !== undefined) ctx.io.stderr(`${note}\n`);
  for (const line of redactionNotices(saved.recorded)) ctx.io.stderr(`${line}\n`);
}

const applyCommand: CommandSpec = {
  name: 'apply',
  summary: "write a fleet file's persons, processes, flows and settings, all or none",
  needsHome: true,
  // Loosening a limit takes your typed code; whether it does is known only as it runs.
  hardToUndo: (_args, options) => options.dryRun !== true,
  reads: (_args, options) => options.dryRun === true,
  readsSpec: { only: ['--dry-run'] },
  terminal: (_args, options) => (options.dryRun === true ? undefined : { kind: 'prompt' }),
  configure(command) {
    command
      .requiredOption(
        '-f, --file <file>',
        '- to read the fleet from stdin, a file in your colony or a temporary folder, or an https link',
      )
      .option(
        '--dry-run',
        'show the fleet in words: each part added, changed or the same, the steps to look at and every error',
      )
      .option(
        '--hash <hash>',
        'apply only the file that --dry-run showed; needed for one from a link',
      );
  },
  async run(ctx, _args, options) {
    await runApply(ctx, {
      ...(typeof options.file === 'string' ? { file: options.file } : {}),
      dryRun: options.dryRun === true,
      ...(typeof options.hash === 'string' ? { hash: options.hash } : {}),
    });
  },
};

const saveCommand: CommandSpec = {
  name: 'save',
  summary: 'write your people, processes, flows and settings as one fleet file',
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'the fleet\'s name: lowercase letters, digits and "-"')
      .option(
        '-o, --out <file>',
        'where to write it: fleets/<name>.toml by default, a temporary folder, or - to print it',
      )
      .option(
        '--share',
        'to post it: without your projects, folders and models only you have, known secrets hidden',
      );
  },
  async run(ctx, args, options) {
    await runSave(ctx, String(args[0]), {
      ...(typeof options.out === 'string' ? { out: options.out } : {}),
      share: options.share === true,
    });
  },
};

// `antctl fleet apply|save` (P24): a whole fleet as one file.
export const fleetCommand: CommandSpec = {
  name: 'fleet',
  summary: 'apply or save a whole fleet as one file',
  needsHome: true,
  subcommands: [applyCommand, saveCommand],
  run() {
    throw new UsageError('say what to do with the fleet', {
      fix: `use \`${COMMAND} fleet apply -f <file>\` or \`${COMMAND} fleet save <name>\``,
    });
  },
};
