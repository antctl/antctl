// Benchmark acceptance (P26): `project set` refuses while a task of the project isn't finished.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli } from './work-helpers.js';

describe('project set and unfinished tasks', () => {
  it('is refused while a task of the project is queued, naming it; works once it is cancelled', async () => {
    const home = await fleet(['ana']);
    const old = path.join(tempDir(), 'old');
    const moved = path.join(tempDir(), 'moved');
    mkdirSync(old, { recursive: true });
    mkdirSync(moved, { recursive: true });
    await ok(home, ['project', 'add', 'shop', old]);
    const made = JSON.parse(
      await ok(home, ['assign', 'ana', '--project', 'shop', '--task', 'tidy the readme', '--json']),
    ) as { task: { id: string }; goal: { id: string } };
    const id = made.task.id;
    await withCore(home, async (ledger) => {
      expect((await ledger.task(id))!.state).toBe('queued');
    });

    const refused = await cli(home, ['project', 'set', 'shop', '--path', moved]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain(id.slice(-8));
    await withCore(home, async (ledger) => {
      expect((await ledger.project('shop'))!.path).toBe(old);
    });

    // A queued task ends with its goal: cancelling the one-off goal cancels it.
    await ok(home, ['goal', made.goal.id.slice(-8), 'cancel']);
    await ok(home, ['project', 'set', 'shop', '--path', moved]);
    await withCore(home, async (ledger) => {
      expect((await ledger.project('shop'))!.path).toBe(moved);
    });
  });
});
