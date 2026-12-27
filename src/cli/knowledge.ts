// `antctl knowledge find [words…]` (FR-01.12): finds the notes an agent opens when it needs them:
// the knowledge of the team, the project and the person, its lessons and its procedures. A run finds
// only what it may see: its own agent's notes, in its task's project, as its model's vendor may see
// them. From outside every run you say whose (`--person`), or look through everyone's.
import { parseAgentRef } from '../agents/names.js';
import {
  findNotes,
  FolderReader,
  noteLine,
  readNotes,
  type NotesOf,
} from '../context/on-demand.js';
import { assertProject } from '../context/show.js';
import { RefusedError, UsageError } from '../errors.js';
import { holds } from '../grants/grants.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { withReadLedger } from './read-ledger.js';

/** The most notes one search prints. */
const MOST = 30;

/** Whose notes the caller may look through, and as which vendor. */
async function placesOf(
  ctx: Context,
  ledger: Ledger,
  asked: { person?: string; project?: string },
): Promise<{ places: NotesOf[]; vendor?: string | undefined; runBy?: string | undefined }> {
  const run = ledger.callerRun();
  if (run === undefined) {
    if (asked.project !== undefined) await assertProject(ledger, asked.project);
    const persons = (await ledger.agents()).filter((one) => one.kind === 'person');
    if (asked.person !== undefined && !persons.some((one) => one.name === asked.person)) {
      throw new UsageError(`there's no person ${asked.person}`, {
        fix: `see them with \`${COMMAND} person list\``,
      });
    }
    const names =
      asked.person === undefined
        ? persons.filter((one) => one.retiredAt === null).map((one) => one.name)
        : [asked.person];
    const projects =
      asked.project === undefined
        ? (await ledger.projects()).map((one) => one.name)
        : [asked.project];
    const all: (string | undefined)[] = projects.length === 0 ? [undefined] : projects;
    return { places: names.flatMap((person) => all.map((project) => ({ person, project }))) };
  }
  if (asked.person !== undefined || asked.project !== undefined) {
    throw new RefusedError('a run looks only through its own notes, in the project it works in', {
      fix: 'leave out --person and --project',
    });
  }
  const row = await ledger.run(run);
  const ref = parseAgentRef(row?.agent ?? '');
  // A process sees a person's notes only when it runs as one (FR-01.09).
  const person =
    ref?.kind === 'person'
      ? ref.name
      : ref
        ? (await holds(ledger, row!.agent!)).as?.name
        : undefined;
  if (person === undefined) return { places: [] };
  const task = row?.task ? await ledger.task(row.task) : undefined;
  const goal = task ? undefined : (await ledger.runContext(run))?.goal;
  const project =
    task?.project ??
    (typeof goal === 'string' ? (await ledger.goal(goal))?.project : undefined) ??
    undefined;
  const lanes = (await readLanes(ctx.home.dir)).file;
  const lane = lanes.lanes[row?.lane ?? ''];
  return { places: [{ person, project }], vendor: lane?.vendor, runBy: lane?.run_by };
}

const findCommand: CommandSpec = {
  name: 'find',
  summary: 'find notes by words: knowledge, lessons and procedures; without words, list them',
  needsHome: true,
  reads: true,
  configure(command) {
    command
      .argument('[words...]', 'words to look for, in any order')
      .option('--person <name>', "only this person's (from outside a run)")
      .option('--project <name>', 'only for work in this project (from outside a run)')
      .addHelpText('after', `\nExample:\n  ${COMMAND} knowledge find "payment retries"`);
  },
  async run(ctx, args, options) {
    const words = (args[0] as string[]).join(' ').split(/\s+/).filter(Boolean);
    const found = await withReadLedger(ctx, async (ledger) => {
      const { places, vendor, runBy } = await placesOf(ctx, ledger, {
        ...(typeof options.person === 'string' ? { person: options.person } : {}),
        ...(typeof options.project === 'string' ? { project: options.project } : {}),
      });
      const reader = new FolderReader(ledger, ctx.home.dir, vendor, runBy);
      const notes = new Map<string, Awaited<ReturnType<typeof readNotes>>['notes'][number]>();
      const texts = new Map<string, string>();
      for (const place of places) {
        const read = await readNotes(reader, ctx.home.dir, place);
        for (const note of read.notes) notes.set(note.path, note);
        for (const [file, text] of read.texts) texts.set(file, text);
      }
      return findNotes([...notes.values()], texts, words);
    });
    if (ctx.json) {
      const rows = found.map(({ note, line }) => ({
        path: note.path,
        title: note.title,
        author: note.author,
        date: note.date,
        ...(note.external ? { external: true } : {}),
        line,
      }));
      ctx.io.stdout(`${JSON.stringify({ folder: ctx.home.dir, notes: rows }, null, 2)}\n`);
      return;
    }
    if (found.length === 0) {
      ctx.io.stdout(words.length === 0 ? 'there are no notes\n' : 'no note has those words\n');
      return;
    }
    const lines = [
      `in ${ctx.home.dir}:`,
      ...found.slice(0, MOST).flatMap(({ note, line }) => {
        const same = line.replace(/^#+\s*/, '') === note.title;
        return [noteLine(note), ...(line === '' || same ? [] : [`    ${line.slice(0, 160)}`])];
      }),
      ...(found.length > MOST ? [`${found.length - MOST} more: give more words`] : []),
    ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  },
};

export const knowledgeCommand: CommandSpec = {
  name: 'knowledge',
  summary: 'find what your agents know: knowledge, lessons and procedures',
  needsHome: true,
  subcommands: [findCommand],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} knowledge find "<words>"\``,
    });
  },
};
