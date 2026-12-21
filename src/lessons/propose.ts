// Proposing a lesson for everyone and answering a proposal (FR-02.07, FR-02.08, FR-03.03, FR-05.10;
// ADR-0024 "Lesson proposals", ADR-0009 point 2, ADR-0018 point 2; P09 points 0.5 and 0.6). A run
// of the lesson's person, or you, proposes it. A lesson whose origin is `external` (read from the
// ledger, never the header) goes to you; else one whose person has `proposals_to` goes to that one
// (a retired one's creator, or you); else it moves into `team/knowledge/` at once. Its request comes
// from `core`, so the proposer's turn goes on; its answers are `share`, `keep` and `drop`, and the
// move or the drop is recorded with the answer, the file written right after under the
// file-history lease, as the deciding caller.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { parseAgentRef } from '../agents/names.js';
import { shortId } from '../cli/ids.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { writeRecorded } from '../history/recorder.js';
import {
  PROPOSAL_ANSWERS,
  type Ledger,
  type LessonRow,
  type ProposalAnswer,
  type RecordedFile,
  type RequestRow,
} from '../ledger/ledger.js';
import { currentLimits } from '../limits/limits.js';
import { COMMAND } from '../name.js';
import { runPerson } from './add.js';
import { isMemoryPath } from './file.js';
import { writeMoved } from './move.js';

/** Where shared lessons go: the team's knowledge (DESIGN A2 "Learning"). */
export const TEAM_KNOWLEDGE = 'team/knowledge';

/** Who the caller is as the one moving a lesson: `you` or a person's (or process's) name. */
function moverName(ledger: Ledger): string {
  const ref = ledger.callerRef();
  if (ref === undefined) throw new RefusedError('a run acting for no person moves no lesson');
  return ref === 'you' ? 'you' : (parseAgentRef(ref)?.name ?? ref);
}

/**
 * Who `person`'s proposals go to (point 0.5): its `proposals_to`, followed past a retired person
 * to that one's creator, or you; undefined when none is set.
 */
export async function proposalsTo(
  ledger: Ledger,
  person: string,
): Promise<'you' | `person:${string}` | undefined> {
  const entry = (await currentLimits(ledger, `person:${person}`)).get('proposals_to');
  if (!entry) return undefined;
  let name = String(entry.value);
  const seen = new Set<string>();
  while (name !== 'you' && name !== person && !seen.has(name)) {
    seen.add(name);
    const agent = await ledger.agent(name);
    if (!agent) break;
    if (agent.kind === 'person' && agent.retiredAt === null) return `person:${name}`;
    const creator = parseAgentRef(agent.creator);
    if (!creator || creator.kind !== 'person') break;
    name = creator.name;
  }
  return 'you';
}

export interface Proposed {
  lesson: LessonRow;
  /** The request it became, when someone must answer first. */
  request?: RequestRow;
  /** Its new path, when it was shared at once. */
  shared?: string;
  /** Why it went where it went. */
  route: string;
  recorded: RecordedFile[];
}

/** Records a refused proposal and throws it (exit 3). */
async function refuse(ledger: Ledger, why: string, lesson: LessonRow): Promise<never> {
  await ledger.recordLessonRefusal({
    command: 'lesson propose',
    why,
    person: lesson.person,
    ...(lesson.project === null ? {} : { project: lesson.project }),
  });
  throw new RefusedError(why);
}

/** The question a proposal's request asks: names, never the lesson's text (FR-02.09). */
function question(lesson: LessonRow, external: boolean): string {
  return [
    `${lesson.person} proposes lesson ${shortId(lesson.id)} (${lesson.path}) for everyone.`,
    external ? 'It came from a run that read outside content, so it comes to you first.' : '',
    `Read it, then answer share (it moves into ${TEAM_KNOWLEDGE}/), keep (it stays ${lesson.person}'s) or drop (it's deleted; file history keeps it): \`${COMMAND} decide <id> share|keep|drop\`.`,
  ]
    .filter((line) => line !== '')
    .join(' ');
}

/** Shares `lesson` into `team/knowledge/` now, as the caller; `record` writes the ledger's side. */
async function moveIntoTeam(
  ledger: Ledger,
  home: string,
  lesson: LessonRow,
  record: (move: { path: string; movedFrom: string; by: string }) => Promise<void>,
): Promise<{ path: string; recorded: RecordedFile[] }> {
  const by = moverName(ledger);
  let moved = '';
  const recorded = await writeRecorded(
    ledger,
    home,
    async () => {
      moved = await writeMoved(home, lesson.path, TEAM_KNOWLEDGE, (header) => ({
        ...header,
        shared_by: by,
        moved_from: lesson.path,
      }));
      const abs = path.join(home, ...moved.split('/'));
      try {
        await record({ path: moved, movedFrom: lesson.path, by });
      } catch (error) {
        rmSync(abs, { force: true });
        throw error;
      }
      rmSync(path.join(home, ...lesson.path.split('/')), { force: true });
      return [lesson.path, moved];
    },
    { project: lesson.project ?? undefined },
  );
  return { path: moved, recorded };
}

/**
 * `antctl lesson propose` (FR-02.07, point 0.6): by a run acting for the lesson's person, or by
 * you. Yours is shared at once: you're who would answer.
 */
export async function proposeLesson(
  ledger: Ledger,
  home: string,
  lesson: LessonRow,
): Promise<Proposed> {
  const caller = ledger.verifiedCaller;
  if (caller.kind === 'run') {
    const person = await runPerson(ledger, caller);
    if (person !== lesson.person) {
      await refuse(
        ledger,
        person === undefined
          ? 'a run acting for no person proposes no lesson'
          : `lesson ${shortId(lesson.id)} is ${lesson.person}'s; ${person} proposes only its own`,
        lesson,
      );
    }
  } else if (caller.kind !== 'local' && caller.kind !== 'owner') {
    throw new RefusedError('the harness proposes no lesson');
  }
  if (!isMemoryPath(lesson.path)) {
    throw new UsageError(
      `lesson ${shortId(lesson.id)} isn't personal any more: it's ${lesson.path}`,
      {
        fix: "only a lesson in a person's memory is proposed",
      },
    );
  }
  const open = await ledger.openProposal(lesson.id);
  if (open !== undefined) {
    throw new AppError(
      `lesson ${shortId(lesson.id)} is proposed already: request ${shortId(open)} is open`,
      {
        fix: 'wait for its answer',
      },
    );
  }
  const yours = caller.kind !== 'run';
  const external = !yours && (await ledger.lessonOrigin(lesson)) === 'external';
  const named = yours || external ? undefined : await proposalsTo(ledger, lesson.person);
  if (external || named !== undefined) {
    const to = external ? 'you' : named!;
    const route = external
      ? 'its origin is external, so it goes to you first'
      : `proposals_to sends it to ${to === 'you' ? 'you' : to}`;
    const { request } = await ledger.proposeLesson({
      lesson: lesson.id,
      to,
      route,
      question: question(lesson, external),
    });
    return { lesson, request: request!, route, recorded: [] };
  }
  const route = yours ? 'you proposed it' : 'no one is named to review proposals';
  const shared = await moveIntoTeam(ledger, home, lesson, async (move) => {
    await ledger.proposeLesson({ lesson: lesson.id, route, share: move });
  });
  return {
    lesson: (await ledger.lesson(lesson.id))!,
    shared: shared.path,
    route,
    recorded: shared.recorded,
  };
}

export interface ProposalAnswered {
  request: RequestRow;
  answer: ProposalAnswer;
  lesson: LessonRow | undefined;
  /** Its new path, on `share`. */
  shared?: string;
  recorded: RecordedFile[];
}

/**
 * Answers a lesson proposal (FR-02.07, ADR-0024): by its addressee only (yours by you only), with
 * `share`, `keep` or `drop`. The answer and its move or drop are recorded together, the file
 * written right after under the file-history lease, as the deciding caller.
 */
export async function answerProposal(
  ledger: Ledger,
  home: string,
  id: string,
  answer: string,
  why?: string,
): Promise<ProposalAnswered> {
  const word = answer.trim().toLowerCase();
  if (!(PROPOSAL_ANSWERS as readonly string[]).includes(word)) {
    throw new UsageError(`a lesson proposal is answered share, keep or drop, not "${answer}"`);
  }
  const choice = word as ProposalAnswer;
  await ledger.mayAnswer(id);
  const lessonId = (await ledger.requestPurpose(id)).lesson ?? '';
  const lesson = await ledger.lesson(lessonId);
  if (!lesson || lesson.goneAt !== null) {
    throw new AppError(`the lesson request ${shortId(id)} proposes is gone`);
  }
  if (choice === 'keep') {
    const request = await ledger.answerRequest(id, choice, why);
    return { request, answer: choice, lesson, recorded: [] };
  }
  if (choice === 'drop') {
    let request: RequestRow | undefined;
    const recorded = await writeRecorded(
      ledger,
      home,
      async () => {
        request = await ledger.answerRequest(id, choice, why);
        rmSync(path.join(home, ...lesson.path.split('/')), { force: true });
        return [lesson.path];
      },
      { project: lesson.project ?? undefined },
    );
    return { request: request!, answer: choice, lesson, recorded };
  }
  let request: RequestRow | undefined;
  const shared = await moveIntoTeam(ledger, home, lesson, async (move) => {
    request = await ledger.answerRequest(id, choice, why, move);
  });
  return {
    request: request!,
    answer: choice,
    lesson: await ledger.lesson(lesson.id),
    shared: shared.path,
    recorded: shared.recorded,
  };
}
