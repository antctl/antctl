// `checkup` lists what the check-up suggests for your agents and flows, asking the tools for their
// models first; `yes`, `no` and `undo` answer one, and are yours only.
import { askTools } from '../checkup/ask.js';
import { listNow, sayNo, sayYes, takeBack } from '../checkup/apply.js';
import type { Suggestion } from '../checkup/find.js';
import { countWords } from '../checkup/line.js';
import { answers, readState, writeState } from '../checkup/kept.js';
import { takeReports, type CheckupDeps } from '../checkup/run.js';
import { UsageError } from '../errors.js';
import { readLanes } from '../lanes/lanes-file.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { guardedLoader, withLedger } from './open.js';
import { localTime } from '../ui/ago.js';

async function asked<T>(ctx: Context, fn: (deps: CheckupDeps) => Promise<T>): Promise<T> {
  const settings = await ctx.settings();
  return withLedger(ctx, (ledger) => fn({ ledger, home: ctx.home.dir, settings }), {
    record: true,
    snapshot: true,
    poke: true,
  });
}

export function listLines(list: readonly Suggestion[]): string[] {
  if (list.length === 0) return ['check-up: nothing to suggest'];
  const lines = [countWords(list.length), ''];
  for (const one of list) {
    lines.push(`${one.id}  ${one.title}${one.kind === 'unused' ? ' (a note)' : ''}`);
    lines.push(`        ${one.why}`);
    if (one.file !== undefined && one.kind !== 'unused') lines.push(`        ${one.file}`);
  }
  lines.push('', `yes: \`${COMMAND} checkup yes <id>\`   no: \`${COMMAND} checkup no <id>\``);
  return lines;
}

async function show(ctx: Context): Promise<void> {
  const list = await asked(ctx, async (deps) => {
    const { file: lanes } = await readLanes(deps.home);
    const reports = await withHost(
      ctx,
      async (host) =>
        askTools(guardedLoader(ctx, deps.ledger), lanes, {
          host,
          env: ctx.io.env,
          baseEnvironment: deps.settings.runs.baseEnvironment,
        }),
      deps.settings,
    );
    const state = await readState(deps.ledger);
    takeReports(state, reports);
    state.asked = new Date().toISOString();
    await writeState(deps.ledger, state);
    return listNow(deps);
  });
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        suggestions: list.map(({ id, kind, title, why, file }) => ({
          id,
          kind,
          title,
          why,
          file: file ?? null,
        })),
      })}\n`,
    );
    return;
  }
  ctx.io.stdout(
    listLines(list)
      .map((line) => `${line}\n`)
      .join(''),
  );
}

async function showAnswered(ctx: Context): Promise<void> {
  const said = await asked(ctx, async (deps) => [...(await answers(deps.ledger)).values()]);
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({ answered: said.map(({ id, answer, at, title }) => ({ id, answer, at, title })) })}\n`,
    );
    return;
  }
  const lines =
    said.length === 0
      ? ['you have answered none']
      : said.map(
          (one) => `${one.id}  ${one.answer} ${localTime(one.at).slice(0, 10)}  ${one.title}`,
        );
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

function answering(
  name: 'yes' | 'no' | 'undo',
  summary: string,
  say: (deps: CheckupDeps, id: string) => Promise<string>,
): CommandSpec {
  return {
    name,
    summary,
    needsHome: true,
    yours: true,
    configure(command) {
      command.argument(name === 'undo' ? '<id>' : '<id...>', "a suggestion's id");
    },
    async run(ctx, args) {
      const ids = [args[0]].flat().map(String);
      for (const id of ids) ctx.io.stdout(`${await asked(ctx, (deps) => say(deps, id))}\n`);
    },
  };
}

export const checkupCommand: CommandSpec = {
  name: 'checkup',
  summary: 'what could be better in your agents and flows, each a yes or a no',
  needsHome: true,
  subcommands: [
    answering('yes', 'make a suggested change', sayYes),
    answering('no', 'keep it as it is', sayNo),
    answering('undo', 'take a yes back', takeBack),
  ],
  configure(command) {
    command.option('--answered', 'your yes and no so far, with their ids');
  },
  async run(ctx, args, options) {
    if (args.some((one) => typeof one === 'string')) {
      throw new UsageError('say yes, no or undo', { fix: `\`${COMMAND} checkup --help\`` });
    }
    await (options.answered === true ? showAnswered(ctx) : show(ctx));
  },
};
