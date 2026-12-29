// P19 point 13: the three leftovers from P26's benchmark, as tests on clean temp folders.
// `project set` is refused while a task isn't finished; whether a lane's tool can ask comes from its
// adapter; the flow dry run prices a person's step on that person's lane.
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assign, fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

describe('project set and unfinished tasks (P19 point 13)', () => {
  it('is refused naming each task not finished, and works once they are done', async () => {
    const home = await fleet(['ana']);
    const old = projectFolder(home, 'old');
    const moved = projectFolder(home, 'moved');
    await ok(home, ['project', 'add', 'shop', old]);
    const first = await assign(home, ['ana', '--task', 'tidy up', '--project', 'shop']);
    const second = await assign(home, ['ana', '--task', 'tidy more', '--project', 'shop']);

    const refused = await cli(home, ['project', 'set', 'shop', '--path', moved]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('project shop has 2 tasks not finished');
    expect(refused.stderr).toContain(first.slice(-8));
    expect(refused.stderr).toContain(second.slice(-8));
    expect(refused.stderr).toContain('finish or stop them first');
    await withCore(home, async (ledger) => {
      expect((await ledger.project('shop'))!.path).toBe(old);
    });

    await withCore(home, async (ledger) => {
      for (const task of [first, second]) {
        const run = await ledger.startRun({
          task,
          lane: 'claude-code/haiku',
          kind: 'task',
          agent: 'person:ana',
          why: 'test',
          effort: 'low',
        });
        await ledger.endRun(run.id, { reason: 'report', task: 'done' });
      }
    });
    const changed = await cli(home, ['project', 'set', 'shop', '--path', moved]);
    expect(changed.code, changed.stderr).toBe(0);
    await withCore(home, async (ledger) => {
      expect((await ledger.project('shop'))!.path).toBe(moved);
    });
  });
});

describe('asks, from the adapter (P19 point 13)', () => {
  it("status --lanes --json says each lane's asks, from its adapter's askFlags()", async () => {
    const home = await fleet(['ana']);
    writePart(home, 'asker', { code: 'export function askFlags() { return ["--ask"]; }\n' });
    writePart(home, 'no-ask', { code: 'export function askFlags() { return null; }\n' });
    writePart(home, 'silent', { code: 'export const marker = 1;\n' });
    const lane = (tool: string): string =>
      `\n[lanes."${tool}/m"]\ntool = "${tool}"\nmodel = "m"\nvendor = "v"\npool = "openrouter"\ntier = "mid"\n`;
    appendFileSync(path.join(home, 'lanes.toml'), lane('asker') + lane('no-ask') + lane('silent'));
    const status = JSON.parse(await ok(home, ['status', '--lanes', '--json'])) as {
      lanes: { lane: string; tool: string; asks?: boolean }[];
    };
    const asks = Object.fromEntries(status.lanes.map((one) => [one.lane, one.asks]));
    expect(asks['claude-code/haiku']).toBe(true);
    expect(asks['asker/m']).toBe(true);
    expect(asks['no-ask/m']).toBe(false);
    expect(asks['silent/m']).toBe(false);
  });
});

const FLOW = `name = "priced"

[[step]]
id = "by-ana"
who = "ana"
does = "Sum it up."

[[step]]
id = "on-lane"
who = "claude-code/haiku"
does = "Check it."

[[step]]
id = "own-lane"
who = "ana"
lane = "codex/luna"
does = "Again."
`;

describe("the dry run and a person's lane (P19 point 13)", () => {
  it("names the person's lane on a step with no history, and a step's own lane wins", async () => {
    const home = await fleet(['ana']);
    const file = path.join(tempDir(), 'priced.toml');
    writeFileSync(file, FLOW);
    await ok(home, ['create', 'flow', 'priced', '-f', file]);
    const out = JSON.parse(await ok(home, ['flow', 'start', 'priced', '--dry-run', '--json'])) as {
      dryRun: { steps: { id: string; cost?: { basis?: string; lane?: string } }[] };
    };
    const cost = (id: string) => out.dryRun.steps.find((one) => one.id === id)?.cost;
    expect(cost('by-ana')).toMatchObject({ basis: 'none', lane: 'claude-code/haiku' });
    expect(cost('on-lane')).toMatchObject({ basis: 'none', lane: 'claude-code/haiku' });
    expect(cost('own-lane')).toMatchObject({ lane: 'codex/luna' });
    expect(await ok(home, ['flow', 'start', 'priced', '--dry-run'])).toContain(
      'by-ana: calls a model; tokens no history on claude-code/haiku',
    );
  });
});
