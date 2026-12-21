// Benchmark acceptance (P26): the flow dry run prices a person's step on that person's lane.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fleet, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';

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

describe("the dry run and a person's lane", () => {
  it("names the person's lane on a step with no history, and a step's own lane wins", async () => {
    const home = await fleet(['ana']);
    const file = path.join(tempDir(), 'priced.toml');
    writeFileSync(file, FLOW);
    await ok(home, ['create', 'flow', 'priced', '-f', file]);
    const out = JSON.parse(await ok(home, ['flow', 'start', 'priced', '--dry-run', '--json'])) as {
      dry_run: { steps: { id: string; cost?: { basis?: string; lane?: string } }[] };
    };
    const cost = (id: string) => out.dry_run.steps.find((one) => one.id === id)?.cost;
    expect(cost('by-ana')).toMatchObject({ basis: 'none', lane: 'claude-code/haiku' });
    expect(cost('on-lane')).toMatchObject({ basis: 'none', lane: 'claude-code/haiku' });
    expect(cost('own-lane')).toMatchObject({ lane: 'codex/luna' });
  });
});
