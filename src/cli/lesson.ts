// `antctl lesson add "<title>" (--text "<body>" | --file <md> | -) [--project <p>] [--person <p>]
// [--propose]` and `antctl lesson propose <lesson>` (FR-02.03, FR-02.04, FR-02.07; P09 phases 1
// and 3): writes a lesson with its header, into the calling run's person's memory or its folder for
// one project, or, from you, into the person you name; it applies from that person's next run.
// Proposing shares it into `team/knowledge/` at once, or asks whoever must answer first.
import { setupPath } from '../files/setup-path.js';
import { UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import type { RecordedFile } from '../ledger/ledger.js';
import { addLesson } from '../lessons/add.js';
import { resolveLesson } from '../lessons/move.js';
import { proposeLesson, type Proposed } from '../lessons/propose.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { redactionNotices, withLedger } from './open.js';

const SOURCE_FIX = 'give it with --text "<text>", --file <file.md>, or - to read it from stdin';

/** The lesson's text: from exactly one of `--text`, `--file` and stdin (`-` or `--file -`). */
async function lessonText(
  ctx: Context,
  source: string | undefined,
  options: Record<string, unknown>,
): Promise<string> {
  if (source !== undefined && source !== '-') {
    throw new UsageError(`"${source}" isn't a way to give the lesson's text`, { fix: SOURCE_FIX });
  }
  const text = typeof options.text === 'string' ? options.text : undefined;
  const file = typeof options.file === 'string' ? options.file : undefined;
  const given = [text, file, source].filter((one) => one !== undefined);
  if (given.length === 0) throw new UsageError('a lesson needs its text', { fix: SOURCE_FIX });
  if (given.length > 1) throw new UsageError("give the lesson's text one way", { fix: SOURCE_FIX });
  if (text !== undefined) return text;
  if (file !== undefined && file !== '-') {
    return readTextFile(setupPath(ctx, file, `${COMMAND} lesson add --file`));
  }
  if (!ctx.io.readAll) throw new UsageError("this command can't read stdin here");
  return ctx.io.readAll();
}

/** What a proposal did, in lines. */
function proposedLines(proposed: Proposed): string[] {
  const id = shortId(proposed.lesson.id);
  if (proposed.shared !== undefined) {
    return [`shared lesson ${id} with everyone: it's ${proposed.shared} (${proposed.route})`];
  }
  const request = proposed.request!;
  return [
    `proposed lesson ${id}: request ${shortId(request.id)} to ${request.addressee} is open (${proposed.route})`,
    `it stays ${proposed.lesson.person}'s and applies to it meanwhile`,
  ];
}

const addCommand: CommandSpec = {
  name: 'add',
  summary: "write a lesson: one durable fact, for your person's next runs",
  needsHome: true,
  configure(command) {
    command
      .argument('<title>', 'its title, one line')
      .argument('[source]', '- to read its text from stdin')
      .option('--text <text>', 'its text (Markdown)')
      .option('--file <file.md>', 'a file holding its text; - reads stdin')
      .option('--project <name>', "write it into the person's folder for this project")
      .option('--person <name>', "whose lesson it is (yours to give, not a run's)")
      .option('--propose', 'propose it for everyone right away');
  },
  async run(ctx, args, options) {
    const title = String(args[0]);
    const source = typeof args[1] === 'string' ? args[1] : undefined;
    const text = await lessonText(ctx, source, options);
    const out = await withLedger(
      ctx,
      async (ledger) => {
        const added = await addLesson(ledger, ctx.home.dir, {
          title,
          text,
          project: typeof options.project === 'string' ? options.project : undefined,
          person: typeof options.person === 'string' ? options.person : undefined,
        });
        const proposed =
          options.propose === true
            ? await proposeLesson(ledger, ctx.home.dir, added.lesson)
            : undefined;
        return { added, proposed };
      },
      { poke: options.propose === true },
    );
    const { lesson } = out.added;
    const lines = [
      `wrote lesson ${shortId(lesson.id)} to ${lesson.path}`,
      `it applies from ${lesson.person}'s next run${lesson.project ? `, tagged with project ${lesson.project}` : ''}`,
      ...(out.proposed ? proposedLines(out.proposed) : []),
    ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
    const recorded: RecordedFile[] = [...out.added.recorded, ...(out.proposed?.recorded ?? [])];
    for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
  },
};

const proposeCommand: CommandSpec = {
  name: 'propose',
  summary: 'propose a lesson for everyone: shared at once, or asked first',
  needsHome: true,
  configure(command) {
    command.argument('<lesson>', "the end of the lesson's id (6 or more characters), or its file");
  },
  async run(ctx, args) {
    const proposed = await withLedger(
      ctx,
      async (ledger) =>
        proposeLesson(
          ledger,
          ctx.home.dir,
          await resolveLesson(ledger, ctx.home.dir, ctx.io.cwd, String(args[0])),
        ),
      { poke: true },
    );
    ctx.io.stdout(
      proposedLines(proposed)
        .map((line) => `${line}\n`)
        .join(''),
    );
    for (const line of redactionNotices(proposed.recorded)) ctx.io.stderr(`${line}\n`);
  },
};

// `antctl lesson add|propose` (P09 phases 1 and 3).
export const lessonCommand: CommandSpec = {
  name: 'lesson',
  summary: 'write a lesson, or propose one for everyone',
  needsHome: true,
  subcommands: [addCommand, proposeCommand],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} lesson add "<title>" --text "<text>"\` or \`${COMMAND} lesson propose <lesson>\``,
    });
  },
};
