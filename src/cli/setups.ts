// `antctl setups`, `setups show <name>` and `setups use <name>`: the ready setups for the folder you
// are in. The list and `show` only read; `use` makes every part or nothing, and never changes a part
// you have. The folder, its git and your session are the caller's, so none of it is a daemon's read.
import path from 'node:path';
import { EXIT, QuietExit, RefusedError } from '../errors.js';
import type { FleetEnv } from '../fleets/apply.js';
import { nestDir } from '../home/home.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { SetupPlace, SetupPlan, SetupValues } from '../setups/plan.js';
import { confirmChange } from './confirm.js';
import type { CommandSpec, Context } from './context.js';
import { collect } from './create.js';
import { guardedLoader, redactionNotices, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { toolProgramNames } from './tools.js';

/** Where the ready setups are read from: the examples this call was given, else the app's. */
export function setupsDir(ctx: Context): string | undefined {
  return ctx.io.examplesDir === undefined ? undefined : path.join(ctx.io.examplesDir, 'setups');
}

/** Where setups are looked at from: `folder`, else the one the call is in. */
export async function placeOf(
  ctx: Context,
  ledger: Ledger,
  folder = ctx.io.cwd,
): Promise<SetupPlace> {
  const { gitEnvOf, isGitRepo } = await import('../worktrees/git.js');
  const { readPickFacts } = await import('../lanes/pick.js');
  const git = gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings: await ctx.settings() });
  return {
    folder: path.resolve(folder),
    home: ctx.home.dir,
    nest: nestDir(ctx.io.env, ctx.io.homedir, ctx.io.cwd),
    git: await isGitRepo(git, folder),
    facts: await readPickFacts(ledger, ctx.home.dir),
  };
}

function envOf(ctx: Context, ledger: Ledger, place: SetupPlace): FleetEnv {
  return {
    home: ctx.home.dir,
    lanes: place.facts.lanes,
    loader: guardedLoader(ctx, ledger),
    ledger,
    // A setup that can't be made leaves no row behind.
    record: false,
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
}

/** The terminal's width; undefined when the output isn't one, and then no line is cut. */
const widthOf = (ctx: Context): number | undefined =>
  ctx.io.isTerminal ? process.stdout.columns : undefined;

/**
 * `text` behind `head`, wrapped at its spaces to the terminal: the next lines start with `under`,
 * by default blanks as wide as `head`. A narrow terminal gets a small indent instead.
 */
function hang(
  width: number | undefined,
  head: string,
  text: string,
  under = ' '.repeat(head.length),
): string[] {
  if (width === undefined || head.length + text.length <= width) return [head + text];
  const next = width - under.length < 24 ? '    ' : under;
  const out: string[] = [];
  let line = head;
  let empty = true;
  for (const word of text.split(' ')) {
    if (!empty && line.length + 1 + word.length > width) {
      out.push(line);
      line = next + word;
    } else {
      line += empty ? word : ` ${word}`;
    }
    empty = false;
  }
  return [...out, line];
}

const print = (ctx: Context, lines: readonly string[]): void => {
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
};

async function runList(ctx: Context): Promise<void> {
  const { readSetups } = await import('../setups/read.js');
  const { fitHere } = await import('../setups/plan.js');
  const setups = await readSetups(setupsDir(ctx));
  const found = await withReadLedger(ctx, async (ledger) => {
    const place = await placeOf(ctx, ledger);
    const out = [];
    for (const setup of setups) out.push({ setup, fit: await fitHere(ledger, setup, place) });
    return out;
  });
  if (ctx.json) {
    const list = found.map(({ setup, fit }) => ({
      name: setup.name,
      fits: fit.fits,
      missing: fit.missing,
      models: fit.models,
      description: setup.description,
    }));
    ctx.io.stdout(`${JSON.stringify({ setups: list }, null, 2)}\n`);
    return;
  }
  if (found.length === 0) {
    print(ctx, ['no setups are installed with this app']);
    return;
  }
  const width = Math.max(...found.map((one) => one.setup.name.length)) + 4;
  const under = ' '.repeat(width + 2);
  const wide = widthOf(ctx);
  const head = ({ setup }: (typeof found)[number]): string[] =>
    hang(wide, `  ${setup.name.padEnd(width)}`, setup.description);
  const lines: string[] = [];
  const ready = found.filter((one) => one.fit.fits);
  if (ready.length > 0) {
    lines.push('ready setups for this folder:', '');
    for (const one of ready) {
      const models = Object.entries(one.fit.models).map(([slot, lane]) => `${slot} ${lane}`);
      lines.push(...head(one), ...hang(wide, `${under}fits: `, one.setup.setup.fits));
      if (models.length > 0) lines.push(...hang(wide, `${under}models: `, models.join(', ')));
      lines.push('');
    }
  }
  const short = found.filter((one) => !one.fit.fits);
  if (short.length > 0) {
    lines.push('these need something first:', '');
    for (const one of short) {
      lines.push(...head(one), ...one.fit.missing.flatMap((what) => hang(wide, under, what)), '');
    }
  }
  lines.push(`look at one: ${COMMAND} setups show <name>`);
  print(ctx, lines);
}

/** The options you gave, as typed again, then what each open blank still needs. */
async function useCommandLine(planned: SetupPlan, values: SetupValues): Promise<string> {
  const { shellWord } = await import('../sync/proposals.js');
  const given = (
    [
      ['--model', values.models],
      ['--set', values.blanks],
      ['--name', values.names],
    ] as const
  ).flatMap(([option, pairs]) =>
    Object.entries(pairs).map(([key, value]) => `${option} ${shellWord(`${key}=${value}`)}`),
  );
  const open = planned.open.map((one) => `--set ${one.name}="..."`);
  return [`${COMMAND} setups use ${planned.setup.name}`, ...given, ...open].join(' ');
}

/** What the setup makes, one line per step, in columns. */
function partLines(planned: SetupPlan, width: number | undefined): string[] {
  const rows = planned.parts.flatMap((part): { who?: string }[] => part.steps ?? [part]);
  const whoWidth = Math.max(0, ...rows.map((one) => one.who?.length ?? 0)) + 5;
  const idWidth =
    Math.max(5, ...planned.parts.flatMap((part) => part.steps ?? []).map((s) => s.id.length)) + 4;
  const row = (label: string, who: string | undefined, what: string | undefined): string[] => {
    if (who === undefined) return hang(width, label, what ?? '');
    return what ? hang(width, `${label}${who.padEnd(whoWidth)}`, what) : [`${label}${who}`];
  };
  /** Persons and processes are one line each, their names in a column of their own. */
  const labelWidth =
    Math.max(
      idWidth - 2,
      ...planned.parts.map((part) => (part.steps ? 0 : `${part.kind} ${part.name}`.length)),
    ) + 4;
  return planned.parts.flatMap((part) =>
    part.steps === undefined
      ? row(`  ${`${part.kind} ${part.name}`.padEnd(labelWidth)}`, part.who, part.what)
      : [
          `  ${part.kind} ${part.name}`,
          ...part.steps.flatMap((step) =>
            row(`    ${step.id.padEnd(idWidth)}`, step.who, step.what || undefined),
          ),
        ],
  );
}

/** Each filled slot's model and how full its plan is, within 80 columns. */
function modelLines(planned: SetupPlan, width: number | undefined): string[] {
  const slots = Object.entries(planned.models);
  if (slots.length === 0) return [];
  const slotWidth = Math.max(...slots.map(([slot]) => slot.length)) + 2;
  const laneWidth = Math.max(...slots.map(([, lane]) => lane.length)) + 2;
  return [
    'its models:',
    ...slots.flatMap(([slot, lane]) =>
      hang(
        Math.min(width ?? 80, 80),
        `  ${slot.padEnd(slotWidth)}${lane.padEnd(laneWidth)}`,
        planned.planUse[slot]!,
      ),
    ),
  ];
}

async function runShow(
  ctx: Context,
  name: string,
  options: Record<string, unknown>,
): Promise<void> {
  const { readSetup } = await import('../setups/read.js');
  const { planSetup, setupOptions } = await import('../setups/plan.js');
  const { harmLines, harmShown, toldLines } = await import('../fleets/link.js');
  const values = setupOptions(options);
  const setup = await readSetup(name, setupsDir(ctx));
  const planned = await withReadLedger(ctx, async (ledger) => {
    const place = await placeOf(ctx, ledger);
    return planSetup(envOf(ctx, ledger, place), setup, values, place);
  });
  const harm = harmLines(planned.fleet, planned.plan, (await ctx.settings()).runs.tools);
  const told = toldLines(planned.fleet);
  const { used, fits } = setup.setup;
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify(
        {
          name: setup.name,
          version: setup.version,
          description: setup.description,
          fits,
          ...(used === undefined ? {} : { used }),
          missing: planned.missing,
          project: planned.project ?? null,
          models: planned.models,
          planUse: planned.planUse,
          harm,
          parts: planned.parts,
          open: planned.open,
          defaults: planned.defaults,
          findings: planned.findings,
          told: told.filter((line) => line !== ''),
          start: planned.start,
          note: setup.setup.note,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const wide = widthOf(ctx);
  const lines = [
    ...hang(wide, `${setup.name}: `, setup.description, '  '),
    ...hang(wide, 'fits: ', fits),
    ...(used === undefined ? [] : hang(wide, 'a real run used: ', used, '  ')),
    ...planned.missing,
    '',
    ...(harm.length > 0
      ? [
          'what in it can do harm:',
          ...harm.flatMap(harmShown).flatMap(([head, text]) => hang(wide, head, text)),
        ]
      : ['nothing in it runs a command or starts by itself']),
    '',
  ];
  const { project } = planned;
  const where = project ? `, in the project ${project.name}${project.add ? ' (new)' : ''}` : '';
  lines.push(`it makes${where}:`, ...partLines(planned, wide));
  const models = modelLines(planned, wide);
  if (models.length > 0) lines.push('', ...models);
  if (planned.open.length > 0 || planned.defaults.length > 0) {
    lines.push(
      '',
      'still to answer:',
      ...planned.open.flatMap((one) =>
        hang(wide, `  ${one.name}: `, `${one.ask}    --set ${one.name}="..."`),
      ),
      ...planned.defaults.flatMap((one) =>
        hang(wide, `  ${one.name}: `, `${one.value}, unless --set ${one.name}="..."`),
      ),
    );
  }
  lines.push(
    ...told.flatMap((line) =>
      line.startsWith('  | ') ? hang(wide, '  | ', line.slice(4), '  | ') : [line],
    ),
  );
  if (planned.findings.length > 0) {
    lines.push('');
    for (const one of planned.findings) {
      lines.push(
        ...hang(wide, `${one.level} (${one.section}): `, one.what, '  '),
        ...hang(wide, '  fix: ', one.fix),
      );
    }
  }
  if (planned.missing.length === 0 && !planned.findings.some((one) => one.level === 'error')) {
    lines.push('', `make it: ${await useCommandLine(planned, values)}`);
  }
  print(ctx, lines);
}

async function runUse(ctx: Context, name: string, options: Record<string, unknown>): Promise<void> {
  const { readSetup } = await import('../setups/read.js');
  const { makeSetup, planSetup, setupOptions } = await import('../setups/plan.js');
  const values = setupOptions(options);
  const setup = await readSetup(name, setupsDir(ctx));
  const look = async (ledger: Ledger) => {
    if (ledger.callerRun() !== undefined) {
      throw new RefusedError("an agent can't use a ready setup", {
        fix: "that is the owner's to decide: ask them in a session",
      });
    }
    const place = await placeOf(ctx, ledger);
    const env = envOf(ctx, ledger, place);
    return { env, planned: await planSetup(env, setup, values, place), folder: place.folder };
  };
  // A look first, so a setup that can't be made changes nothing, not even file history.
  let problems = await withReadLedger(ctx, async (ledger) => (await look(ledger)).planned.problems);
  const done =
    problems.length > 0
      ? undefined
      : await withLedger(
          ctx,
          async (ledger) => {
            const { env, planned, folder } = await look(ledger);
            problems = planned.problems;
            if (problems.length > 0) return undefined;
            return { planned, ...(await makeSetup(env, planned, folder)) };
          },
          { record: true, snapshot: true },
        );
  if (done === undefined) {
    const message = `${setup.name} isn't made, and nothing was changed`;
    if (ctx.json) {
      ctx.io.stdout(
        `${JSON.stringify({ error: 'refused', message, problems, exit: EXIT.refused }, null, 2)}\n`,
      );
    }
    const lines = problems.flatMap((one) => [`  - ${one.what}`, `    fix: ${one.fix}`]);
    ctx.io.stderr([`error: ${message}:`, ...lines].map((line) => `${line}\n`).join(''));
    throw new QuietExit(EXIT.refused);
  }
  const { planned, applied, added } = done;
  if (ctx.json) {
    const { planJson } = await import('../fleets/apply.js');
    ctx.io.stdout(
      `${JSON.stringify(
        {
          ...planJson(planned.plan),
          dryRun: false,
          applied: { wrote: applied.wrote, limits: applied.limits },
          start: planned.start,
          note: setup.setup.note,
          project: planned.project
            ? { name: planned.project.name, added: added !== undefined }
            : null,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    print(ctx, [
      ...(added === undefined ? [] : [`added project ${added}`]),
      ...applied.added.map((one) => `added ${one}`),
      ...applied.wrote.map((file) => `  wrote ${file}`),
      ...planned.findings.map((one) => `warning (${one.section}): ${one.what}; ${one.fix}`),
      ...modelLines(planned, widthOf(ctx)),
      `start it: ${planned.start}`,
      ...(setup.setup.note === undefined ? [] : [setup.setup.note]),
    ]);
  }
  for (const line of redactionNotices(applied.recorded)) ctx.io.stderr(`${line}\n`);
}

/** The choices `show` and `use` take, each repeatable. */
function choices(command: Parameters<NonNullable<CommandSpec['configure']>>[0]): void {
  command
    .argument('<name>', "the setup's name")
    .option('--model <slot=model>', 'the model for a slot (repeatable)', collect)
    .option('--set <blank=text>', 'the answer to what it asks (repeatable)', collect)
    .option('--name <part=name>', 'another name for one of its parts (repeatable)', collect);
}

const showCommand: CommandSpec = {
  name: 'show',
  summary: 'a ready setup filled in with your models: what it makes and what can do harm',
  needsHome: true,
  configure: choices,
  async run(ctx, args, options) {
    await runShow(ctx, String(args[0]), options);
  },
};

const useCommand: CommandSpec = {
  name: 'use',
  summary: "make a ready setup's persons, processes and flows, all or none",
  needsHome: true,
  configure: choices,
  async run(ctx, args, options) {
    await runUse(ctx, String(args[0]), options);
  },
};

export const setupsCommand: CommandSpec = {
  name: 'setups',
  summary: 'the ready setups for this folder; show one, or use it',
  needsHome: true,
  subcommands: [showCommand, useCommand],
  run: runList,
};
