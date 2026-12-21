// P11 phase 4: `antctl handoff` (FR-09.19, FR-09.18, NFR-08; P11 point 0.7). A person moves to
// another lane: its default lane (that line of person.toml, recorded as the caller), its open tasks
// on the old default when their assigner and project allow it, and a running task's next run,
// which starts fresh on the new lane; by you, its creator or itself, and anyone else is refused.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ModHost } from '../src/host/client.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { cli, folder } from './work-helpers.js';

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

const TASK = ['--task', 'do it', '--done-when', 'it is done'];

function personToml(home: string, name: string): string {
  return readFileSync(path.join(home, 'persons', name, 'person.toml'), 'utf8');
}

describe('antctl handoff (FR-09.19, NFR-08, NFR-06)', () => {
  it("moves ana's default and her open tasks across vendors, keeps one its assigner may not move, and lists it", async () => {
    const home = await fleet(['ana', 'bo', 'cy']);
    writeFileSync(
      path.join(home, 'persons', 'ana', 'person.toml'),
      `# ana's settings\n${personToml(home, 'ana')}`,
    );
    // bo may use only Anthropic's lanes; a task bo gave ana stays where it is.
    await ok(home, ['limit', 'set', 'bo', 'allowed_lanes', 'claude-code/*']);
    const goal = await addGoal(home, ['ship it']);
    const one = await assign(home, ['ana', '--goal', goal, ...TASK]);
    const two = await assign(home, ['ana', '--goal', goal, ...TASK]);
    const bo = await liveRun(home, 'person:bo');
    const fromBo = await assign(home, ['ana', '--goal', goal, ...TASK], bo.env);
    const running = await assign(home, ['ana', '--goal', goal, ...TASK]);
    const live = await liveRun(home, 'person:ana', { task: running });
    // Moving her loses nothing recorded: her messages and every row stay (NFR-06).
    await ok(home, ['message', 'ana', 'remember the changelog']);
    const recorded = await withCore(home, async (ledger) => ({
      rows: (await ledger.history()).map((row) => row.id),
      inbox: (await ledger.inbox('person:ana')).map((item) => item.id),
    }));

    const out = await ok(home, ['handoff', 'ana', '--lane', 'codex/luna']);
    expect(out).toContain('ana now works on codex/luna (was claude-code/haiku)');
    expect(out).toContain('moved 3 tasks');
    expect(out).toContain('kept their lane:');
    expect(out).toContain(`task ${fromBo.slice(-8)} on claude-code/haiku:`);
    expect(out).toContain(`task ${running.slice(-8)}: do it (running: this run finishes on`);
    // That line only, the comment kept.
    expect(personToml(home, 'ana')).toContain("# ana's settings\n");
    expect(personToml(home, 'ana')).toContain('default_lane = "codex/luna"');

    await withCore(home, async (ledger) => {
      const ids = new Set((await ledger.history()).map((row) => row.id));
      expect(recorded.rows.filter((id) => !ids.has(id))).toEqual([]);
      expect((await ledger.inbox('person:ana')).map((item) => item.id)).toEqual(recorded.inbox);
      expect(recorded.inbox.length).toBeGreaterThan(0);
      for (const id of [one, two, running])
        expect((await ledger.task(id))?.lane).toBe('codex/luna');
      expect((await ledger.task(fromBo))?.lane).toBe('claude-code/haiku');
      // The running run finishes where it is.
      const run = await ledger.run(live.run);
      expect(run?.state).toBe('running');
      expect(run?.lane).toBe('claude-code/haiku');
      expect((await ledger.task(running))?.state).toBe('running');
      const moves = (await ledger.history({ type: 'task.moved' })).map(
        (row) => row.body as { task: string; by: string; why: string },
      );
      expect(moves.map((move) => move.task).sort()).toEqual([one, two, running].sort());
      expect(moves.every((move) => move.by === 'you' && move.why.includes('handoff'))).toBe(true);
      // The file's change is recorded as yours.
      const changes = await ledger.fileChanges('persons/ana/person.toml');
      expect(changes.at(-1)?.actor).toBe('local');
    });
    // Its wake runs use the new lane at once: status shows the new default.
    expect(await ok(home, ['status', 'ana'])).toContain('codex/luna');
  });

  it('with --tasks none moves only the default lane, and ana may hand herself off', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship it']);
    const task = await assign(home, ['ana', '--goal', goal, ...TASK]);
    const ana = await liveRun(home, 'person:ana');
    const out = await ok(
      home,
      ['handoff', 'ana', '--lane', 'codex/luna', '--tasks', 'none'],
      ana.env,
    );
    expect(out).not.toContain('moved');
    expect(personToml(home, 'ana')).toContain('default_lane = "codex/luna"');
    await withCore(home, async (ledger) => {
      expect((await ledger.task(task))?.lane).toBe('claude-code/haiku');
    });
  });

  it("refuses a run of another person, and a lane outside ana's allowed_lanes, recorded", async () => {
    const home = await fleet(['ana', 'cy']);
    const cy = await liveRun(home, 'person:cy');
    const refused = await cli(home, ['handoff', 'ana', '--lane', 'codex/luna'], cy.env);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("ana's creator");
    await ok(home, ['limit', 'set', 'ana', 'allowed_lanes', 'claude-code/*']);
    const outside = await cli(home, ['handoff', 'ana', '--lane', 'codex/luna']);
    expect(outside.code).toBe(3);
    expect(outside.stderr).toContain("isn't one the assignee may use");
    expect(await cli(home, ['handoff', 'ana', '--lane', 'nowhere/none'])).toMatchObject({
      code: 3,
    });
    await withCore(home, async (ledger) => {
      const rows = (await ledger.history({ type: 'command.refused' })).map(
        (row) => row.body as { command: string; by: string },
      );
      expect(rows.filter((row) => row.command.startsWith('handoff ana'))).toHaveLength(3);
      expect(rows[0]?.by).toContain(cy.run);
    });
    expect(personToml(home, 'ana')).toContain('default_lane = "claude-code/haiku"');
  });

  it("starts the task's next run fresh on the new lane, its session left behind (P06 point 0.22)", async () => {
    const home = await folder();
    addFakeTool(home);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const goal = await addGoal(home, ['ship it']);
    const id = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'fake:status=partial keep at it',
      '--done-when',
      'it is done',
    ]);
    const ledger: Ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    open.push(ledger, { close: () => host.stop() }, { close: () => pipe.stop() });
    const deps: StartDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: {
        ...DEFAULT_SETTINGS,
        runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
      },
      ledger,
      host,
      receiver: pipe,
      loader: new PartsLoader({ home }),
    };
    const first = await startTask(deps, { task: (await ledger.task(id))! });
    expect(first.outcome?.taskState).toBe('awaiting-assigner');
    expect(first.outcome?.session).toBeDefined();
    await ok(home, ['handoff', 'ana', '--lane', 'fake/print-report']);
    await ok(home, ['task', id, 'retry']);
    const second = await startTask(deps, { task: (await ledger.task(id))! });
    expect(second.run.lane).toBe('fake/print-report');
    expect(second.outcome?.session).not.toBe(first.outcome?.session);
    expect(await ledger.runContext(second.run.id)).not.toHaveProperty('resumed_from');
  });
});
