// `antctl lesson add` (FR-02.03, FR-02.04, FR-02.02, FR-01.06, FR-05.10, FR-09.20; P09 points
// 0.1–0.4): a person's lesson, written by the harness with its header. A run of a person (a task
// or wake run) writes into that person's folder, a process run with an `as` grant into that
// person's; a run with no person writes no memory and is refused. You, a main session or a `desk`
// name the person; your lesson is `reviewed` already, with origin `local`. The header's origin is
// the calling run's (the ledger's), its `project` the run's project, whether or not that project
// limits its vendors now. Nothing is written outside your colony.
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AGENT_FOLDERS } from '../agents/files.js';
import { agentRef, parseAgentRef } from '../agents/names.js';
import type { Caller } from '../cli/caller.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { holds } from '../grants/grants.js';
import { writeRecorded } from '../history/recorder.js';
import { uuidv7 } from '../ledger/ids.js';
import { callerOrigin, type Ledger, type LessonRow, type RecordedFile } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { formatLesson, lessonFile, memoryFolder, type LessonHeader } from './file.js';

export interface LessonInput {
  title: string;
  /** The lesson's Markdown, without a header. */
  text: string;
  /** Write it into the person's folder for this project. */
  project?: string | undefined;
  /** The person it's for: yours to give, never a run's. */
  person?: string | undefined;
}

export interface AddedLesson {
  lesson: LessonRow;
  header: LessonHeader;
  recorded: RecordedFile[];
}

/** Who a lesson is for and where it goes, worked out from the caller. */
interface Target {
  person: string;
  /** The project tag (point 0.3): `--project`, else the run's project. */
  project: string | undefined;
  /** The per-project folder's project, when `--project` was given. */
  folder: string | undefined;
  status: LessonHeader['status'];
}

/** Records a refused `lesson add` and throws it (exit 3). */
async function refuse(
  ledger: Ledger,
  why: string,
  detail: Record<string, unknown>,
  fix?: string,
): Promise<never> {
  await ledger.recordLessonRefusal({ command: 'lesson add', why, ...detail });
  throw new RefusedError(why, fix ? { fix } : {});
}

/** True when `person` is hired into `project`: its folder for the project is there (FR-01.05). */
function hired(home: string, person: string, project: string): boolean {
  return existsSync(path.join(home, AGENT_FOLDERS.person, person, 'projects', project));
}

/** The project a run works in: its task's, or its goal's for a wake run (point 0.3). */
async function runProject(
  ledger: Ledger,
  caller: Extract<Caller, { kind: 'run' }>,
): Promise<string | undefined> {
  if (caller.task !== null) return (await ledger.task(caller.task))?.project ?? undefined;
  const goal = (await ledger.runContext(caller.run))?.goal;
  if (typeof goal !== 'string') return undefined;
  return (await ledger.goal(goal))?.project ?? undefined;
}

/**
 * The person a run acts for (point 0.2): its own person's, or the person a process runs as with an
 * `as` grant; none for a run with no person.
 */
export async function runPerson(
  ledger: Ledger,
  caller: Extract<Caller, { kind: 'run' }>,
): Promise<string | undefined> {
  const agent = caller.agent === null ? undefined : parseAgentRef(caller.agent);
  if (agent?.kind === 'person') return agent.name;
  if (agent?.kind === 'process') {
    return (await holds(ledger, agentRef('process', agent.name))).as?.name;
  }
  return undefined;
}

/** A run's lesson: for its own person, in its own project (point 0.2). */
async function runTarget(
  ledger: Ledger,
  home: string,
  caller: Extract<Caller, { kind: 'run' }>,
  input: LessonInput,
): Promise<Target> {
  const agent = caller.agent === null ? undefined : parseAgentRef(caller.agent);
  if (input.person !== undefined) {
    return refuse(
      ledger,
      `a run writes lessons only for its own person; naming one with --person is yours`,
      { person: input.person },
      'leave --person out: a lesson of yours goes to your own person',
    );
  }
  const person = await runPerson(ledger, caller);
  if (person === undefined) {
    const who =
      agent?.kind === 'process'
        ? `process ${agent.name} runs as no person (it has no \`as\` grant)`
        : caller.agent === 'bare'
          ? 'a bare lane acts for no person'
          : `a ${caller.runKind} run acts for no person`;
    return refuse(ledger, `${who}, so it writes no memory`, {}, 'report what you learned instead');
  }
  const own = await runProject(ledger, caller);
  if (input.project !== undefined) {
    if (own !== undefined && input.project !== own) {
      return refuse(
        ledger,
        `a run in project ${own} writes no lesson for project ${input.project}`,
        { person, project: input.project },
        `use --project ${own}, or leave it out`,
      );
    }
    if (input.project !== own && !hired(home, person, input.project)) {
      return refuse(
        ledger,
        `${person} isn't hired into project ${input.project}`,
        { person, project: input.project },
        'leave --project out to write it into your own memory',
      );
    }
  }
  return {
    person,
    project: input.project ?? own,
    folder: input.project,
    status: 'unreviewed',
  };
}

/** Your lesson: for the person you name, reviewed already (point 0.2). */
async function yourTarget(ledger: Ledger, home: string, input: LessonInput): Promise<Target> {
  const person = input.person;
  if (person === undefined) {
    throw new UsageError('say whose lesson it is', {
      fix: `add --person <name>; \`${COMMAND} status\` lists your persons`,
    });
  }
  const agent = await ledger.agent(person);
  if (!agent || agent.kind !== 'person' || agent.retiredAt !== null) {
    throw new UsageError(`there's no current person named "${person}"`, {
      fix: `\`${COMMAND} status\` lists your persons`,
    });
  }
  if (input.project !== undefined) {
    if (!(await ledger.project(input.project))) {
      throw new UsageError(`there's no project named "${input.project}"`);
    }
    if (!hired(home, person, input.project)) {
      throw new UsageError(`${person} isn't hired into project ${input.project}`, {
        fix: `a person is hired into a project with \`${COMMAND} create person --project\`, which adds ${AGENT_FOLDERS.person}/${person}/projects/${input.project}/`,
      });
    }
  }
  return { person, project: input.project, folder: input.project, status: 'reviewed' };
}

/** The title on one line, and the text without a header of its own. */
function cleaned(input: LessonInput): { title: string; text: string } {
  const title = input.title.replace(/\s+/g, ' ').trim();
  if (title === '') throw new UsageError('a lesson needs its title');
  const text = input.text.replace(/\r\n/g, '\n').trim();
  if (text === '') throw new UsageError("a lesson needs its text: what's worth remembering");
  const first = text.split('\n', 1)[0]!.trimEnd();
  if (first === '+++' || first === '---') {
    throw new UsageError('give the lesson without a header', {
      fix: `\`${COMMAND} lesson add\` writes the header for you`,
    });
  }
  return { title, text };
}

/** Writes a lesson as the ledger's caller (FR-02.03) and records it. */
export async function addLesson(
  ledger: Ledger,
  home: string,
  input: LessonInput,
): Promise<AddedLesson> {
  const { title, text } = cleaned(input);
  const caller = ledger.verifiedCaller;
  let target: Target;
  if (caller.kind === 'run') target = await runTarget(ledger, home, caller, input);
  else if (caller.kind === 'local' || caller.kind === 'owner') {
    target = await yourTarget(ledger, home, input);
  } else throw new RefusedError(`the harness writes no lesson`);

  const folder = memoryFolder(target.person, target.folder);
  // FR-02.02: knowledge stays in your colony; names are checked, and so is the path.
  const relative = path.relative(home, path.join(home, ...folder.split('/')));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new AppError(`a lesson would be written outside your colony (${folder})`);
  }
  const date = new Date(Math.floor(Date.now() / 1000) * 1000);
  const header: LessonHeader = {
    id: uuidv7(),
    title,
    status: target.status,
    person: target.person,
    task: caller.kind === 'run' ? (caller.task ?? '') : '',
    run: caller.kind === 'run' ? caller.run : '',
    date,
    origin: callerOrigin(caller),
    ...(target.project === undefined ? {} : { project: target.project }),
  };
  let lesson: LessonRow | undefined;
  const recorded = await writeRecorded(
    ledger,
    home,
    async () => {
      mkdirSync(path.join(home, ...folder.split('/')), { recursive: true });
      const file = lessonFile(home, folder, date, title);
      const abs = path.join(home, ...file.split('/'));
      await writeTextFile(abs, formatLesson(header, text));
      try {
        lesson = await ledger.addLesson({
          id: header.id,
          path: file,
          person: target.person,
          title,
          status: target.status,
          project: target.project,
        });
      } catch (error) {
        rmSync(abs, { force: true });
        throw error;
      }
      return [file];
    },
    { project: target.project },
  );
  return { lesson: lesson!, header, recorded };
}
