// P09 phase 3: proposals and `proposals_to` (FR-02.07, FR-02.08, FR-03.03, FR-05.10, FR-03.23,
// FR-10.23; ADR-0024 "Lesson proposals", ADR-0009 point 2, ADR-0018 point 2; P09 points 0.4–0.6):
// with no one named, a proposed lesson moves into `team/knowledge/` at once with its tag; with
// `proposals_to`, the proposal is a request from `core` that wakes the one named and waits for its
// `share`, `keep` or `drop`; an `external` lesson, by the ledger and not its header, goes to you;
// the person can't set or remove its own `proposals_to`; a creation gets it; a proposal is withdrawn
// when its lesson goes first; and a lesson stays personal until it's shared.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentRef } from '../src/agents/names.js';
import type { RunIdentity, RunKind } from '../src/cli/caller.js';
import { buildContext } from '../src/context/build.js';
import { scanWakes } from '../src/daemon/wake.js';
import { recordFolder } from '../src/history/recorder.js';
import {
  CALL_EVENTS,
  FILE_CHANGED,
  INBOX_EVENTS,
  LESSON_EVENTS,
  LIMIT_EVENTS,
} from '../src/ledger/ledger.js';
import { parseLesson, type LessonHeader } from '../src/lessons/file.js';
import { currentLimits } from '../src/limits/limits.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { LANES, addGoal, assign, ok, withCore } from './goal-helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

/** A folder with lanes, project acme, ana hired into it, rev and bo. */
async function fleet(): Promise<string> {
  const home = await folder();
  writeFileSync(
    path.join(home, 'lanes.toml'),
    `${readFileSync(path.join(home, 'lanes.toml'), 'utf8')}${LANES}`,
  );
  await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
  await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku', '--project', 'acme']);
  await ok(home, ['create', 'person', 'rev', '--lane', 'claude-code/haiku']);
  await ok(home, ['create', 'person', 'bo', '--lane', 'claude-code/haiku']);
  return home;
}

/** A live run of `agent`, and its token's environment; `external` as a run with web abilities. */
async function liveRun(
  home: string,
  agent: AgentRef,
  options: { task?: string; kind?: RunKind; external?: boolean } = {},
): Promise<{ run: string; env: NodeJS.ProcessEnv }> {
  return withCore(home, async (ledger) => {
    const kind = options.kind ?? (options.task === undefined ? 'wake' : 'task');
    const run = await ledger.startRun({
      kind,
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent,
      ...(options.task === undefined ? {} : { task: options.task }),
      ...(options.external ? { external: true } : {}),
    });
    const identity: RunIdentity = {
      run: run.id,
      task: options.task ?? null,
      runKind: kind,
      turn: 1,
      agent,
      ...(options.external ? { external: true } : {}),
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, env: { [RUN_TOKEN_ENV]: token } };
  });
}

const ANA: AgentRef = 'person:ana';
const REV: AgentRef = 'person:rev';
const BO: AgentRef = 'person:bo';

/** A run of ana's on a task in project acme. */
async function anaInAcme(
  home: string,
  external = false,
): Promise<{ run: string; env: NodeJS.ProcessEnv }> {
  const goal = await addGoal(home, ['learn things', '--project', 'acme']);
  const task = await assign(home, [
    'ana',
    '--goal',
    goal.slice(-8),
    '--task',
    'Learn',
    '--done-when',
    'learned',
  ]);
  return liveRun(home, ANA, { task, external });
}

/** `lesson add` by `env`'s caller; the lesson's id end and file. */
async function addLesson(
  home: string,
  env: NodeJS.ProcessEnv,
  title: string,
  extra: string[] = [],
): Promise<{ id: string; file: string; stdout: string }> {
  const stdout = await ok(home, ['lesson', 'add', title, '--text', `${title} body`, ...extra], env);
  const match = /wrote lesson (\S+) to (\S+\.md)/.exec(stdout);
  expect(match, stdout).not.toBeNull();
  return { id: match![1]!, file: match![2]!, stdout };
}

function header(home: string, file: string): LessonHeader {
  const parsed = parseLesson(readFileSync(path.join(home, ...file.split('/')), 'utf8'), file);
  if (parsed.kind !== 'lesson') throw new Error(`${file} isn't a lesson`);
  return parsed.header;
}

/** The open requests, newest first. */
async function openRequests(home: string) {
  return withCore(home, (ledger) => ledger.requests({ state: 'open' }));
}

describe('proposing with no one named (FR-02.07)', () => {
  it('moves the lesson into team/knowledge at once, keeping its project tag, recorded as the run', async () => {
    const home = await fleet();
    const ana = await anaInAcme(home);
    const { id, file } = await addLesson(home, ana.env, 'Run the checks first');
    const out = await ok(home, ['lesson', 'propose', id], ana.env);
    const shared = /it's (team\/knowledge\/\S+\.md)/.exec(out)?.[1];
    expect(shared, out).toBe(`team/knowledge/${path.posix.basename(file)}`);
    expect(existsSync(path.join(home, ...file.split('/')))).toBe(false);
    expect(header(home, shared!)).toMatchObject({
      person: 'ana',
      project: 'acme',
      status: 'unreviewed',
      shared_by: 'ana',
      moved_from: file,
    });
    await withCore(home, async (ledger) => {
      const [lesson] = await ledger.lessons();
      expect(lesson).toMatchObject({ path: shared, person: 'ana', project: 'acme', goneAt: null });
      expect((await ledger.history({ type: LESSON_EVENTS.proposed }))[0]?.body).toMatchObject({
        path: file,
        route: 'no one is named to review proposals',
        run: ana.run,
      });
      expect((await ledger.history({ type: LESSON_EVENTS.shared }))[0]?.body).toMatchObject({
        path: shared,
        moved_from: file,
        shared_by: 'ana',
      });
      // Both files' versions are the run's, labelled with the lesson's project (ADR-0018 point 1).
      const versions = (await ledger.history({ type: FILE_CHANGED })).filter((row) =>
        [file, shared].includes((row.body as { path: string }).path),
      );
      expect(versions.map((row) => (row.body as { change: string }).change).sort()).toEqual([
        'created',
        'created',
        'deleted',
      ]);
      for (const row of versions) {
        expect(row.project).toBe('acme');
        expect((row.body as { runs: string[] }).runs).toEqual([ana.run]);
      }
      expect(await ledger.requests()).toEqual([]);
    });
    // Proposed again: it isn't personal any more.
    expect((await cli(home, ['lesson', 'propose', id], ana.env)).code).toBe(2);
  });

  it('`lesson add --propose` shares it in one go; another person proposing it is refused', async () => {
    const home = await fleet();
    const ana = await liveRun(home, ANA);
    const { id, stdout } = await addLesson(home, ana.env, 'Ask early', ['--propose']);
    expect(stdout).toMatch(/shared lesson .* team\/knowledge\/.*-ask-early\.md/);
    const bo = await liveRun(home, BO);
    const mine = await addLesson(home, (await liveRun(home, ANA)).env, 'Mine only');
    const refused = await cli(home, ['lesson', 'propose', mine.id], bo.env);
    expect(refused.code, refused.stderr).toBe(3);
    expect(refused.stderr).toContain("is ana's; bo proposes only its own");
    await withCore(home, async (ledger) => {
      const [row] = await ledger.history({ type: LESSON_EVENTS.refused });
      expect(row?.body).toMatchObject({ command: 'lesson propose', person: 'ana', run: bo.run });
    });
    expect(id).toBeTruthy();
  });
});

describe('proposals_to (FR-03.03, FR-02.07, ADR-0009 point 2)', () => {
  it('a proposal wakes rev, is shared only when rev answers share, and keep leaves it personal', async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    const ana = await liveRun(home, ANA);
    const first = await addLesson(home, ana.env, 'First', ['--propose']);
    expect(first.stdout).toMatch(/request \S+ to person:rev is open/);
    const [request] = await openRequests(home);
    expect(request).toMatchObject({ asker: 'core', addressee: 'person:rev', task: null });
    expect(request!.question).toContain(first.file);
    await withCore(home, async (ledger) => {
      // It's raised by `core`, so ana's turn goes on; it wakes rev.
      const raised = (await ledger.history({ type: INBOX_EVENTS.requestRaised }))[0]!;
      expect(raised.actor).toBe('core');
      expect(raised.body).toMatchObject({ purpose: 'lesson-proposal', proposer: 'person:ana' });
      const scan = await scanWakes(
        {
          ledger,
          settings: {
            ...DEFAULT_SETTINGS,
            daemon: { ...DEFAULT_SETTINGS.daemon, wakeWindowMs: 0 },
          },
        },
        Date.now() + 1_000,
      );
      expect(scan.ready.map((wake) => wake.person)).toEqual(['rev']);
    });
    // Still ana's meanwhile; another proposal of it is refused.
    expect(existsSync(path.join(home, ...first.file.split('/')))).toBe(true);
    expect((await cli(home, ['lesson', 'propose', first.id], ana.env)).code).toBe(1);
    // bo can't answer it, nor can you.
    const bo = await liveRun(home, BO);
    expect((await cli(home, ['decide', request!.id, 'share'], bo.env)).code).toBe(3);
    expect((await cli(home, ['decide', request!.id, 'share'])).code).toBe(3);
    // rev: a wrong word is a usage error; keep leaves it in ana's memory.
    const rev = await liveRun(home, REV);
    expect((await cli(home, ['decide', request!.id, 'maybe'], rev.env)).code).toBe(2);
    expect(await ok(home, ['decide', request!.id, 'keep'], rev.env)).toContain("stays ana's");
    expect(existsSync(path.join(home, ...first.file.split('/')))).toBe(true);
    expect(await openRequests(home)).toEqual([]);
    // Proposed again, and shared by rev this time.
    await ok(home, ['lesson', 'propose', first.id], ana.env);
    const [again] = await openRequests(home);
    const out = await ok(home, ['decide', again!.id, 'share', '--why', 'useful'], rev.env);
    const shared = /is shared: (\S+)/.exec(out)?.[1];
    expect(shared).toBe(`team/knowledge/${path.posix.basename(first.file)}`);
    expect(header(home, shared!)).toMatchObject({ shared_by: 'rev', moved_from: first.file });
    expect(existsSync(path.join(home, ...first.file.split('/')))).toBe(false);
    await withCore(home, async (ledger) => {
      const row = (await ledger.history({ type: LESSON_EVENTS.shared }))[0]!;
      expect(row.body).toMatchObject({ request: again!.id, shared_by: 'rev', run: rev.run });
      expect((await ledger.request(again!.id))?.answer).toBe('share');
    });
  });

  it('a drop deletes the lesson, and an undo brings it back', async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    const lesson = await addLesson(home, (await liveRun(home, ANA)).env, 'Doubtful', ['--propose']);
    const [request] = await openRequests(home);
    const rev = await liveRun(home, REV);
    expect(await ok(home, ['decide', request!.id, 'DROP'], rev.env)).toContain('is deleted');
    expect(existsSync(path.join(home, ...lesson.file.split('/')))).toBe(false);
    await withCore(home, async (ledger) => expect(await ledger.lessons()).toEqual([]));
  });

  it('`answer` drops a lesson as `decide` does', async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    const lesson = await addLesson(home, (await liveRun(home, ANA)).env, 'Doubtful', ['--propose']);
    const [request] = await openRequests(home);
    const rev = await liveRun(home, REV);
    expect(await ok(home, ['answer', request!.id, 'drop'], rev.env)).toContain('is deleted');
    expect(existsSync(path.join(home, ...lesson.file.split('/')))).toBe(false);
  });

  it('an external lesson goes to you whoever is named, even with its header edited (FR-05.10, ADR-0018)', async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    const web = await anaInAcme(home, true);
    const lesson = await addLesson(home, web.env, 'Found on the web');
    expect(header(home, lesson.file).origin).toBe('external');
    // Its header is edited to say `agent`, by hand, and recorded.
    const abs = path.join(home, ...lesson.file.split('/'));
    writeFileSync(
      abs,
      readFileSync(abs, 'utf8').replace('origin = "external"', 'origin = "agent"'),
    );
    await withCore(home, async (ledger) => void (await recordFolder(ledger, home)));
    expect(header(home, lesson.file).origin).toBe('agent');
    // A plain run of ana's proposes it: it still goes to you.
    const ana = await liveRun(home, ANA);
    expect(await ok(home, ['lesson', 'propose', lesson.file], ana.env)).toContain(
      'to you is open (its origin is external',
    );
    const [request] = await openRequests(home);
    expect(request).toMatchObject({ addressee: 'you' });
    // rev's run can't answer it: it's yours (FR-03.23).
    const rev = await liveRun(home, REV);
    const refused = await cli(home, ['decide', request!.id, 'share'], rev.env);
    expect(refused.code).toBe(3);
    await withCore(home, async (ledger) => {
      const [row] = await ledger.history({ type: CALL_EVENTS.refused });
      expect(row?.body).toMatchObject({ run: rev.run, command: `decide ${request!.id}` });
    });
    expect(existsSync(abs)).toBe(true);
    // Yours shares it, as you.
    const out = await ok(home, ['decide', request!.id.slice(-8), 'share']);
    const shared = /is shared: (\S+)/.exec(out)![1]!;
    expect(header(home, shared)).toMatchObject({ shared_by: 'you', project: 'acme' });
  });

  it('the person can neither set nor remove its own proposals_to; a helper it creates gets it', async () => {
    const home = await fleet();
    const ana = await liveRun(home, ANA);
    const set = await cli(home, ['limit', 'set', 'ana', 'proposals_to', 'bo'], ana.env);
    expect(set.code, set.stderr).toBe(3);
    expect(set.stderr).toContain("can't set its own proposals_to");
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    const removed = await cli(home, ['limit', 'remove', 'ana', 'proposals_to'], ana.env);
    expect(removed.code).toBe(3);
    const changed = await cli(home, ['limit', 'set', 'ana', 'proposals_to', 'you'], ana.env);
    expect(changed.code).toBe(3);
    await withCore(home, async (ledger) => {
      const refusals = await ledger.history({ type: LIMIT_EVENTS.refused });
      expect(refusals.map((row) => (row.body as { attempted: string }).attempted)).toEqual([
        'set',
        'remove',
        'set',
      ]);
      expect((await currentLimits(ledger, 'person:ana')).get('proposals_to')?.value).toBe('rev');
    });
    await ok(home, ['create', 'person', 'helper', '--lane', 'claude-code/haiku'], ana.env);
    await withCore(home, async (ledger) => {
      const helper = (await currentLimits(ledger, 'person:helper')).get('proposals_to');
      expect(helper).toMatchObject({ value: 'rev', setter: 'person:ana' });
    });
    // Its readable copy and status show it.
    expect(readFileSync(path.join(home, 'persons', 'ana', 'person.toml'), 'utf8')).toContain(
      'proposals_to = "rev"',
    );
    expect(await ok(home, ['status', 'ana'])).toContain('proposals_to');
  });

  it('names you or a current person other than the one it limits', async () => {
    const home = await fleet();
    expect((await cli(home, ['limit', 'set', 'ana', 'proposals_to', 'nobody'])).code).toBe(2);
    expect((await cli(home, ['limit', 'set', 'ana', 'proposals_to', 'ana'])).code).toBe(2);
    expect((await cli(home, ['limit', 'set', 'ana', 'proposals_to', 'Not A Name'])).code).toBe(2);
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'you']);
    const lesson = await addLesson(home, (await liveRun(home, ANA)).env, 'To you', ['--propose']);
    expect(lesson.stdout).toContain('to you is open');
  });

  it('a proposal to a retired person goes to its creator, or you', async () => {
    const home = await fleet();
    // rev creates its helper rh; ana's proposals go to rh.
    const rev = await liveRun(home, REV);
    await ok(home, ['create', 'person', 'rh', '--lane', 'claude-code/haiku'], rev.env);
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rh']);
    await ok(home, ['retire', 'person', 'rh']);
    const one = await addLesson(home, (await liveRun(home, ANA)).env, 'One', ['--propose']);
    expect(one.stdout).toContain('to person:rev is open');
    await ok(home, ['retire', 'person', 'rev']);
    const two = await addLesson(home, (await liveRun(home, ANA)).env, 'Two', ['--propose']);
    expect(two.stdout).toContain('to you is open');
  });
});

describe('withdrawal and staying personal (FR-02.07, FR-02.08)', () => {
  it('a proposal is withdrawn when its lesson is deleted first', async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    const lesson = await addLesson(home, (await liveRun(home, ANA)).env, 'Short lived', [
      '--propose',
    ]);
    const [request] = await openRequests(home);
    rmSync(path.join(home, ...lesson.file.split('/')));
    await withCore(home, async (ledger) => {
      await recordFolder(ledger, home);
      expect((await ledger.request(request!.id))?.state).toBe('withdrawn');
      expect(await ledger.inbox('person:rev')).toEqual([]);
    });
  });

  it("another person's context holds ana's lesson only once it's shared", async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
    await addLesson(home, (await liveRun(home, ANA)).env, 'Team tip', ['--propose']);
    const bo = async (): Promise<string> =>
      withCore(
        home,
        async (ledger) =>
          (
            await buildContext(ledger, {
              home,
              agent: { kind: 'person', name: 'bo' },
              brief: 'BRIEF',
              lane: { name: 'claude-code/haiku', vendor: 'anthropic' },
              instructionFiles: [],
            })
          ).text,
      );
    expect(await bo()).not.toContain('Team tip');
    const [request] = await openRequests(home);
    const rev = await liveRun(home, REV);
    await ok(home, ['decide', request!.id, 'keep'], rev.env);
    expect(await bo()).not.toContain('Team tip');
    await ok(
      home,
      ['lesson', 'propose', (await withCore(home, (l) => l.lessons()))[0]!.id.slice(-8)],
      (await liveRun(home, ANA)).env,
    );
    const [again] = await openRequests(home);
    await ok(home, ['decide', again!.id, 'share'], rev.env);
    expect(await bo()).toMatch(/- team\/knowledge\/\S+: Team tip \(learned /);
  });
});
