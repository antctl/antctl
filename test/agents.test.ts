// P05 phase 1: run identity names its agent (ADR-0023 point 6, FR-09.24): run kinds, task-less
// runs, a `desk` acting as you, ownership of what a run writes, and the agent and project registry
// with its creation tree (FR-14.06, FR-14.12, FR-03.15).
import { describe, expect, it } from 'vitest';
import { badName } from '../src/agents/names.js';
import {
  coreCaller,
  localCaller,
  resolveCaller,
  type RunIdentity,
  type RunKind,
} from '../src/cli/caller.js';
import { AppError, RefusedError, UsageError } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { REGISTRY_EVENTS, WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { folder } from './work-helpers.js';

async function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

/** Starts a task-less run of `kind` for `agent` as the harness, with a live token for turn 1. */
async function liveRun(
  ledger: Ledger,
  kind: Extract<RunKind, 'wake' | 'desk'>,
  agent?: `person:${string}`,
): Promise<{ run: string; token: string }> {
  const run = await ledger.startRun({
    kind,
    lane: 'a/x',
    why: 'test',
    effort: 'low',
    pipe: '\\\\.\\pipe\\antctl-test',
    ...(agent ? { agent } : {}),
  });
  const identity: RunIdentity = { run: run.id, task: null, runKind: kind, turn: 1, agent };
  const { token } = await tokenForTurn(ledger, identity);
  return { run: run.id, token };
}

/** The ledger opened with `token` in the environment. */
function asToken(home: string, token: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: resolveCaller({ [RUN_TOKEN_ENV]: token }) });
}

describe('agent names (P05 point 0.1, FR-14.06)', () => {
  it('are lowercase letters, digits and "-", from a letter, at most 40, not reserved', () => {
    expect(badName('reviewer')).toBeUndefined();
    expect(badName('a1-b2')).toBeUndefined();
    expect(badName('x'.repeat(40))).toBeUndefined();
    for (const name of ['', 'Reviewer', '1st', '-a', 'a_b', 'a b', 'x'.repeat(41), '_hidden']) {
      expect(badName(name), name).toBeDefined();
    }
    for (const name of ['you', 'local', 'core', 'outside', 'bare']) {
      expect(badName(name), name).toMatch(/uses itself/);
    }
  });
});

describe('run kinds and task-less runs (FR-09.24, ADR-0023 point 6)', () => {
  it("give a person's wake run, with no task, a token that resolves to it naming its agent", async () => {
    const home = await folder();
    const ledger = await core(home);
    let run: string;
    let token: string;
    try {
      ({ run, token } = await liveRun(ledger, 'wake', 'person:ana'));
      expect(await ledger.run(run)).toMatchObject({
        kind: 'wake',
        task: null,
        agent: 'person:ana',
        pipe: '\\\\.\\pipe\\antctl-test',
        state: 'running',
      });
      const [started] = await ledger.history({ type: WORK_EVENTS.runStarted });
      expect(started?.body).not.toHaveProperty('task');
      const [issued] = await ledger.history({ type: WORK_EVENTS.tokenIssued });
      expect(issued?.body).toMatchObject({ run, agent: 'person:ana', turn: 1 });
      expect(issued?.body).not.toHaveProperty('task');
    } finally {
      await ledger.close();
    }
    const asRun = await asToken(home, token);
    try {
      expect(asRun.verifiedCaller).toMatchObject({
        kind: 'run',
        run,
        task: null,
        runKind: 'wake',
        agent: 'person:ana',
      });
      const { row } = await asRun.append({ type: 'run.note', body: { run, text: 'hello' } });
      expect(row).toMatchObject({ actor: `run:${run}`, origin: 'agent' });
    } finally {
      await asRun.close();
    }
  });

  it('check which kinds have a task and an agent', async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      const base = { lane: 'a/x', why: 'w', effort: 'low' as const };
      const task = await ledger
        .as(localCaller())
        .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      await expect(ledger.startRun({ ...base, kind: 'wake', task: task.id })).rejects.toThrow(
        /a wake run has no task/,
      );
      // Only the harness starts runs.
      await expect(ledger.as(localCaller()).startRun({ ...base, kind: 'desk' })).rejects.toThrow(
        /only the harness starts runs, not local/,
      );
      await expect(ledger.startRun({ ...base, kind: 'task' })).rejects.toThrow(/needs its task/);
      await expect(ledger.startRun({ ...base, kind: 'wake' })).rejects.toThrow(/no agent/);
      await expect(ledger.startRun({ ...base, kind: 'desk', agent: 'person:ana' })).rejects.toThrow(
        AppError,
      );
      await expect(
        ledger.startRun({ ...base, kind: 'process', task: task.id, agent: 'person:ana' }),
      ).rejects.toThrow(/process run can't have the agent person:ana/);
      await expect(
        ledger.startRun({ ...base, kind: 'check', task: task.id, agent: 'bare' }),
      ).rejects.toThrow(AppError);
      const bare = await ledger.startRun({ ...base, kind: 'task', task: task.id, agent: 'bare' });
      expect(bare).toMatchObject({ kind: 'task', task: task.id, agent: 'bare' });
    } finally {
      await ledger.close();
    }
  });

  it("record a desk token's call as you, with the desk run beside it", async () => {
    const home = await folder();
    const ledger = await core(home);
    let run: string;
    let token: string;
    try {
      ({ run, token } = await liveRun(ledger, 'desk'));
    } finally {
      await ledger.close();
    }
    const desk = await asToken(home, token);
    try {
      expect(desk.verifiedCaller).toMatchObject({ kind: 'local', desk: run });
      const { row } = await desk.append({ type: 'note.added', body: { text: 'from the desk' } });
      expect(row).toMatchObject({ actor: 'local', origin: 'local' });
      expect(row.body).toEqual({ text: 'from the desk', desk: run });
      // As you, a desk creates as you.
      expect(await desk.addAgent('person', 'helper')).toMatchObject({
        creator: 'you',
        actor: 'local',
      });
    } finally {
      await desk.close();
    }
  });
});

describe('what a run may write (ADR-0023 point 6)', () => {
  it('refuses, and records, a row about another run or task, or one only the harness writes', async () => {
    const home = await folder();
    const ledger = await core(home);
    let wake: { run: string; token: string };
    let other: string;
    let task: string;
    try {
      task = (await ledger.as(localCaller()).createTask({ kind: 'check', title: 't', lane: 'a/x' }))
        .id;
      other = (await liveRun(ledger, 'wake', 'person:bo')).run;
      wake = await liveRun(ledger, 'wake', 'person:ana');
    } finally {
      await ledger.close();
    }
    const asRun = await asToken(home, wake.token);
    try {
      await expect(asRun.append({ type: 'run.note', body: { run: other } })).rejects.toThrow(
        /only about its own run/,
      );
      // A wake run has no task, so any task is another's.
      await expect(
        asRun.append({ type: 'run.note', body: { run: wake.run, task } }),
      ).rejects.toThrow(/only about its own run/);
      await expect(
        asRun.append({ type: WORK_EVENTS.runEnded, body: { run: wake.run, reason: 'report' } }),
      ).rejects.toThrow(/only the harness writes run.ended rows/);
      await expect(
        asRun.append({ type: REGISTRY_EVENTS.personCreated, body: { run: wake.run, name: 'x' } }),
      ).rejects.toThrow(RefusedError);
    } finally {
      await asRun.close();
    }
    const check = await core(home);
    try {
      const refused = await check.history({ type: WORK_EVENTS.runRefused });
      expect(refused.map((row) => row.body)).toEqual([
        expect.objectContaining({
          run: wake.run,
          attempted: 'run.note',
          about: { run: other, task: null },
        }),
        expect.objectContaining({ attempted: 'run.note', about: { run: wake.run, task } }),
        expect.objectContaining({ attempted: WORK_EVENTS.runEnded }),
        expect.objectContaining({ attempted: REGISTRY_EVENTS.personCreated }),
      ]);
      expect(refused.every((row) => row.actor === 'core')).toBe(true);
    } finally {
      await check.close();
    }
  });
});

describe('the agent and project registry (FR-14.06, FR-14.12, FR-03.15)', () => {
  /** You create ana; a run of ana creates bo; a run of bo creates cy and the process dee. */
  async function tree(home: string): Promise<void> {
    const ledger = await core(home);
    const you = ledger.as(localCaller());
    await you.addAgent('person', 'ana');
    await you.addProject('shop', 'C:\\work\\shop');
    const anaRun = await liveRun(ledger, 'wake', 'person:ana');
    await ledger.close();
    const asAna = await asToken(home, anaRun.token);
    await asAna.addAgent('person', 'bo');
    await asAna.close();
    const again = await core(home);
    const boRun = await liveRun(again, 'wake', 'person:bo');
    await again.close();
    const asBo = await asToken(home, boRun.token);
    await asBo.addAgent('person', 'cy');
    await asBo.addAgent('process', 'dee');
    await asBo.close();
  }

  it('records who created each agent, and answers the creator and the creation tree', async () => {
    const home = await folder();
    await tree(home);
    const ledger = await core(home);
    try {
      expect(await ledger.creator('ana')).toBe('you');
      expect(await ledger.creator('bo')).toBe('person:ana');
      expect(await ledger.creator('dee')).toBe('person:bo');
      expect((await ledger.agent('bo'))?.actor).toMatch(/^run:/);
      expect((await ledger.creationTree('ana')).map((agent) => agent.ref)).toEqual([
        'person:bo',
        'person:cy',
        'process:dee',
      ]);
      expect((await ledger.creationTree('bo')).map((agent) => agent.name)).toEqual(['cy', 'dee']);
      expect(await ledger.creationTree('cy')).toEqual([]);
      expect(await ledger.project('shop')).toMatchObject({
        path: 'C:\\work\\shop',
        creator: 'you',
        actor: 'local',
      });
    } finally {
      await ledger.close();
    }
  });

  it('rebuilds the registry and the tree the same from history', async () => {
    const home = await folder();
    await tree(home);
    const ledger = await core(home);
    try {
      await ledger.as(localCaller()).retireAgent('cy');
      const before = {
        agents: await ledger.agents(),
        projects: await ledger.projects(),
        tree: await ledger.creationTree('ana'),
      };
      expect(before.agents.find((agent) => agent.name === 'cy')?.retiredBy).toBe('local');
      await ledger.rebuild();
      expect({
        agents: await ledger.agents(),
        projects: await ledger.projects(),
        tree: await ledger.creationTree('ana'),
      }).toEqual(before);
    } finally {
      await ledger.close();
    }
  });

  it('never uses a name twice, a retired one or the other kind included', async () => {
    const home = await folder();
    const you = (await core(home)).as(localCaller());
    try {
      await you.addAgent('person', 'ana');
      await you.addAgent('process', 'nightly');
      await you.retireAgent('ana');
      expect(await you.nameUsed('ana')).toBe(true);
      expect(await you.nameUsed('zed')).toBe(false);
      await expect(you.addAgent('person', 'ana')).rejects.toThrow(/since retired/);
      await expect(you.addAgent('person', 'nightly')).rejects.toThrow(/used by the process/);
      await expect(you.addAgent('process', 'You')).rejects.toThrow(UsageError);
      await expect(you.retireAgent('ana')).rejects.toThrow(/retired already/);
      await expect(you.addProject('shop', '/work/shop')).resolves.toMatchObject({ name: 'shop' });
      await expect(you.addProject('shop', '/work/shop')).rejects.toThrow(/already/);
    } finally {
      await you.close();
    }
  });

  it('refuses a creation by a run acting for no person or process, and by the harness', async () => {
    const home = await folder();
    const ledger = await core(home);
    let token: string;
    try {
      const task = await ledger
        .as(localCaller())
        .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const run = await ledger.startRun({
        kind: 'check',
        task: task.id,
        lane: 'a/x',
        why: 'w',
        effort: 'low',
      });
      ({ token } = await tokenForTurn(ledger, {
        run: run.id,
        task: task.id,
        runKind: 'check',
        turn: 1,
      }));
      await expect(ledger.addAgent('person', 'ana')).rejects.toThrow(/the harness/);
    } finally {
      await ledger.close();
    }
    const asRun = await asToken(home, token);
    try {
      await expect(asRun.addAgent('person', 'ana')).rejects.toThrow(/acts for no person/);
    } finally {
      await asRun.close();
    }
  });

  it("can't be scrubbed: a registry row keeps every field (P05 point 0.12)", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await ledger.as(localCaller()).addAgent('person', 'ana');
      const [row] = await ledger.history({ type: REGISTRY_EVENTS.personCreated });
      await expect(ledger.as(localCaller()).scrub(row!.id)).rejects.toThrow(/holds no text/);
    } finally {
      await ledger.close();
    }
  });
});
