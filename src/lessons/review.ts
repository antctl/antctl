// `antctl review` (FR-02.06, FR-02.10, FR-03.23, FR-02.09; ADR-0018 points 1 and 5; P09 point
// 0.7): the listing, open to anyone, groups by person every unreviewed lesson in a person's memory
// (its own or a project's) and in `team/knowledge/`, every file there with no valid header, and the
// open proposals addressed to you; a run's listing leaves out what its lane's vendor may not see,
// and says how many. Keeping, editing, dropping and promoting are yours only: each is a
// `lesson.reviewed` row and a file-history version as you, so a lesson you keep, edit or promote is
// your text from then on.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { AppError, UsageError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import {
  LESSON_PROPOSAL,
  type Ledger,
  type LessonRow,
  type Origin,
  type RecordedFile,
  type ReviewAction,
} from '../ledger/ledger.js';
import { visibleFor } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { resolveId } from '../cli/ids.js';
import { formatLesson, isMemoryPath, parseLesson, type ParsedLesson } from './file.js';
import { folderPath, looksLikePath, readLessonFile, writeMoved } from './move.js';
import { TEAM_KNOWLEDGE } from './propose.js';
import { knowledgeFiles, knowledgeFolders } from './scan.js';

/** One file in the listing: an unreviewed lesson, or a file with no valid header. */
export interface ReviewEntry {
  kind: 'lesson' | 'no-header';
  path: string;
  /** The person whose layer it's in, or `team`. */
  person: string;
  id?: string;
  title?: string;
  project?: string;
  origin?: Origin | string;
  date?: string;
  /** Why it has no valid header. */
  problem?: string;
  /** Its open proposal's request. */
  proposal?: string;
}

/**
 * One knowledge layer's folder as the listing counts it (P12 point 0.7): its files, how many are
 * lessons (a header that parses), and how many of those are unreviewed (the ledger's status, else
 * the header's).
 */
export interface LayerCount {
  /** The start-up context's layer: 1 the person, 2 team knowledge, 3 the project, 4 the person in the project. */
  layer: 1 | 2 | 3 | 4;
  /** From your colony, forward slashes, e.g. `persons/ana/memory`. */
  folder: string;
  person: string | null;
  project: string | null;
  files: number;
  lessons: number;
  unreviewed: number;
}

export interface ReviewListing {
  /** By person (and `team`), sorted. */
  groups: { person: string; entries: ReviewEntry[] }[];
  /** Open lesson proposals addressed to you. */
  proposals: { request: string; lesson: string; path: string; person: string }[];
  /**
   * The knowledge layers' folders in load order, with their counts; filtered as the entries are
   * (`--person`, `--project`), and for a run without a project's folders its vendor may not see.
   */
  layers: LayerCount[];
  /** Left out for the calling run's vendor (FR-02.09). */
  hidden: number;
}

export interface ReviewFilter {
  person?: string | undefined;
  project?: string | undefined;
  origin?: 'external' | undefined;
}

/** The person whose layer `file` is in, or `team`. */
function personOf(file: string): string {
  const parts = file.split('/');
  return parts[0] === 'persons' && parts[1] !== undefined ? parts[1] : 'team';
}

/** True for a file the listing looks at: a person's memory, or the team's knowledge. */
function reviewed(file: string): boolean {
  return isMemoryPath(file) || file.startsWith(`${TEAM_KNOWLEDGE}/`);
}

/** The listing (point 0.7), filtered, and for a run (a `desk` included) by its lane's vendor. */
export async function reviewListing(
  ledger: Ledger,
  home: string,
  filter: ReviewFilter = {},
): Promise<ReviewListing> {
  const visible = await visibleFor(ledger, home);
  const hiddenFor = (project: string | undefined): Promise<boolean> => visible.hides(project);
  const entries: ReviewEntry[] = [];
  const cached = new Map((await ledger.lessons()).map((lesson) => [lesson.path, lesson]));
  for (const file of knowledgeFiles(home).filter(reviewed)) {
    const read = readLessonFile(home, file);
    if (!read) continue;
    const lesson = cached.get(file);
    const parsed = read.parsed;
    const label = (await ledger.fileAuthor(file))?.project;
    if (lesson) {
      // The ledger's status counts, not the header's (an agent can't mark its own reviewed).
      if (lesson.status !== 'unreviewed') continue;
      entries.push({
        kind: 'lesson',
        path: file,
        person: lesson.person,
        id: lesson.id,
        title: lesson.title,
        ...(lesson.project === null ? {} : { project: lesson.project }),
        origin: await ledger.lessonOrigin(lesson),
        date: lesson.addedAt,
        ...(parsed.kind === 'broken' ? { problem: parsed.problem } : {}),
      });
    } else if (parsed.kind === 'lesson') {
      if (parsed.header.status !== 'unreviewed') continue;
      const external = parsed.header.origin === 'external' || (await ledger.writtenExternal(file));
      const project = parsed.header.project ?? label;
      entries.push({
        kind: 'lesson',
        path: file,
        person: parsed.header.person,
        id: parsed.header.id,
        title: parsed.header.title,
        ...(project === undefined ? {} : { project }),
        origin: external ? 'external' : parsed.header.origin,
        date: parsed.header.date.toISOString(),
      });
    } else if (parsed.kind === 'broken' || isMemoryPath(file)) {
      // A memory holds lessons only; the team's own knowledge may be plain text.
      entries.push({
        kind: 'no-header',
        path: file,
        person: personOf(file),
        ...(label === undefined ? {} : { project: label }),
        origin: (await ledger.writtenExternal(file)) ? 'external' : 'unknown',
        problem: parsed.kind === 'broken' ? parsed.problem : 'it has no lesson header',
      });
    }
  }
  const proposals: ReviewListing['proposals'] = [];
  const open = new Map<string, string>();
  for (const request of await ledger.requests({ state: 'open' })) {
    const purpose = await ledger.requestPurpose(request.id);
    if (purpose.purpose !== LESSON_PROPOSAL || purpose.lesson === undefined) continue;
    open.set(purpose.lesson, request.id);
    if (request.addressee !== 'you') continue;
    const lesson = await ledger.lesson(purpose.lesson);
    if (!lesson || (await hiddenFor(lesson.project ?? undefined))) continue;
    proposals.push({
      request: request.id,
      lesson: lesson.id,
      path: lesson.path,
      person: lesson.person,
    });
  }
  let hidden = 0;
  const groups = new Map<string, ReviewEntry[]>();
  for (const entry of entries) {
    if (filter.person !== undefined && entry.person !== filter.person) continue;
    if (filter.project !== undefined && entry.project !== filter.project) continue;
    if (filter.origin !== undefined && entry.origin !== filter.origin) continue;
    if (await hiddenFor(entry.project)) {
      hidden += 1;
      continue;
    }
    if (entry.id !== undefined && open.has(entry.id)) entry.proposal = open.get(entry.id)!;
    groups.set(entry.person, [...(groups.get(entry.person) ?? []), entry]);
  }
  const layers: LayerCount[] = [];
  for (const one of knowledgeFolders(home)) {
    if (filter.person !== undefined && one.person !== filter.person) continue;
    if (filter.project !== undefined && one.project !== filter.project) continue;
    if (one.project !== null && (await hiddenFor(one.project))) continue;
    let lessons = 0;
    let unreviewed = 0;
    for (const file of one.files) {
      const parsed = readLessonFile(home, file)?.parsed;
      if (parsed?.kind !== 'lesson') continue;
      lessons += 1;
      const status = cached.get(file)?.status ?? parsed.header.status;
      if (status === 'unreviewed') unreviewed += 1;
    }
    layers.push({
      layer: one.layer,
      folder: one.folder,
      person: one.person,
      project: one.project,
      files: one.files.length,
      lessons,
      unreviewed,
    });
  }
  return {
    groups: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([person, list]) => ({ person, entries: list })),
    proposals,
    layers,
    hidden,
  };
}

/** What a review action works on: a file in a knowledge layer, and its lesson when it's one. */
export interface ReviewTarget {
  path: string;
  lesson: LessonRow | undefined;
  parsed: ParsedLesson;
  text: string;
}

/** The file `text` names: the end of a lesson's id, or a path to any knowledge file (FR-02.06). */
export async function reviewTarget(
  ledger: Ledger,
  home: string,
  cwd: string,
  text: string,
): Promise<ReviewTarget> {
  let file: string | undefined;
  let lesson: LessonRow | undefined;
  if (looksLikePath(text)) {
    file = folderPath(home, cwd, text);
    if (file === undefined || !knowledgeFiles(home).includes(file)) {
      throw new AppError(`${text} isn't a lesson or knowledge file in your colony`, {
        fix: `\`${COMMAND} review\` lists the unreviewed ones`,
      });
    }
    lesson = await ledger.lessonAt(file);
  } else {
    lesson = await ledger.lesson(await resolveId(ledger, 'lesson', text));
    if (!lesson || lesson.goneAt !== null) {
      throw new AppError(`lesson ${text}'s file is gone`, {
        fix: `\`${COMMAND} history ${lesson?.path ?? '<file>'}\` shows what became of it`,
      });
    }
    file = lesson.path;
  }
  const read = readLessonFile(home, file);
  if (!read) throw new AppError(`${file} can't be read as text`);
  return { path: file, lesson, parsed: read.parsed, text: read.text };
}

/** Where a promotion goes (point 0.7): the person's knowledge, the team's, or a project's. */
export type PromoteTo =
  { layer: 'knowledge' } | { layer: 'team' } | { layer: 'project'; project: string };

export interface Reviewed {
  action: ReviewAction;
  path: string;
  /** A promotion's new path. */
  moved?: string;
  recorded: RecordedFile[];
}

/** The folder a promotion of `target` goes to. */
async function promoteFolder(ledger: Ledger, target: ReviewTarget, to: PromoteTo): Promise<string> {
  if (to.layer === 'team') return TEAM_KNOWLEDGE;
  if (to.layer === 'project') {
    if (!(await ledger.project(to.project))) {
      throw new UsageError(`there's no project named "${to.project}"`);
    }
    return `team/projects/${to.project}/knowledge`;
  }
  const person =
    target.lesson?.person ??
    (target.parsed.kind === 'lesson' ? target.parsed.header.person : undefined) ??
    (personOf(target.path) === 'team' ? undefined : personOf(target.path));
  if (person === undefined || !(await ledger.agent(person))) {
    throw new UsageError(`${target.path} belongs to no person`, {
      fix: 'promote it to the team or a project',
    });
  }
  return `persons/${person}/knowledge`;
}

/** The text `edit` writes: a lesson keeps its header (reviewed), taking a new title or tag given. */
function editedText(target: ReviewTarget, given: string): string {
  const text = given.replace(/\r\n/g, '\n');
  if (target.parsed.kind !== 'lesson') return text;
  const header = { ...target.parsed.header, status: 'reviewed' as const };
  const parsed = parseLesson(text, target.path);
  if (parsed.kind === 'lesson') {
    const { title, project } = parsed.header;
    const rest: Omit<typeof header, 'project'> & { project?: string } = { ...header };
    delete rest.project;
    return formatLesson(
      { ...rest, title, ...(project === undefined ? {} : { project }) },
      parsed.body,
    );
  }
  if (parsed.kind === 'broken') {
    throw new UsageError(`the edited header doesn't parse: ${parsed.problem}`, {
      fix: 'fix it, or give the text alone: the header is kept for you',
    });
  }
  return formatLesson(header, parsed.body);
}

/**
 * Carries out a review action as you (FR-02.10): keep and edit set `status = "reviewed"`, promote
 * moves the file with `promoted_by` and `moved_from`, drop deletes it. Each is a `lesson.reviewed`
 * row and the file's version as you, under the file-history lease.
 */
export async function reviewAction(
  ledger: Ledger,
  home: string,
  target: ReviewTarget,
  action:
    | { action: 'keep' }
    | { action: 'edit'; text: string }
    | { action: 'drop'; why?: string | undefined }
    | { action: 'promote'; to: PromoteTo },
): Promise<Reviewed> {
  ledger.onlyYou(`review ${action.action}`);
  const project = target.lesson?.project ?? undefined;
  const abs = (file: string): string => path.join(home, ...file.split('/'));
  const record = (extra: { move?: Parameters<Ledger['reviewLesson']>[0]['move']; why?: string }) =>
    ledger.reviewLesson({
      lesson: target.lesson?.id,
      path: target.path,
      action: action.action,
      ...extra,
    });
  let moved: string | undefined;
  const recorded = await writeRecorded(
    ledger,
    home,
    async () => {
      switch (action.action) {
        case 'keep': {
          if (target.parsed.kind !== 'lesson') {
            throw new UsageError(`${target.path} has no lesson header to mark reviewed`, {
              fix: `\`${COMMAND} review edit\` it with a header, promote or drop it`,
            });
          }
          // The ledger's status counts for a recorded lesson; the header's for any other.
          const status = target.lesson?.status ?? target.parsed.header.status;
          if (status === 'reviewed') throw new UsageError(`${target.path} is reviewed already`);
          await record({});
          const header = { ...target.parsed.header, status: 'reviewed' as const };
          await writeTextFile(abs(target.path), formatLesson(header, target.parsed.body));
          return [target.path];
        }
        case 'edit': {
          const text = editedText(target, action.text);
          await record({});
          await writeTextFile(abs(target.path), text);
          return [target.path];
        }
        case 'drop':
          await record(action.why === undefined ? {} : { why: action.why });
          rmSync(abs(target.path), { force: true });
          return [target.path];
        case 'promote': {
          const folder = await promoteFolder(ledger, target, action.to);
          if (path.posix.dirname(target.path) === folder) {
            throw new UsageError(`${target.path} is in ${folder} already`);
          }
          moved = await writeMoved(home, target.path, folder, (header) => ({
            ...header,
            status: 'reviewed',
            promoted_by: 'you',
            moved_from: target.path,
          }));
          const to =
            action.to.layer === 'project' ? `project:${action.to.project}` : action.to.layer;
          try {
            await record({ move: { path: moved, movedFrom: target.path, by: 'you', to } });
          } catch (error) {
            rmSync(abs(moved), { force: true });
            throw error;
          }
          rmSync(abs(target.path), { force: true });
          return [target.path, moved];
        }
      }
    },
    { project },
  );
  return { action: action.action, path: target.path, ...(moved ? { moved } : {}), recorded };
}

/** How many lessons wait for your review: the unreviewed ones whose files are there. */
export async function unreviewedCount(ledger: Ledger): Promise<number> {
  return (await ledger.lessons()).filter((lesson) => lesson.status === 'unreviewed').length;
}
