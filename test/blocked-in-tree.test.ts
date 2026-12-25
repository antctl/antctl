// A job that reported blocked, in `antctl tree --json` and `antctl task` (FR-09.27, FR-17.19): with
// nothing named that would start it again it is blocked and to decide, with the agent's reason; one
// that waits says for what. The runs are the fake tool's.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TreeData, TreeNode } from '../src/tree/build.js';
import { ok } from './goal-helpers.js';
import { give, runFleet, runTask, type RunFleet } from './p19-r07-helpers.js';
import { cli } from './work-helpers.js';

const blocked = (...more: string[]): string[] => [
  'report',
  ...['--status', 'blocked', '--summary', 'no key to the shop', '--outputs', 'none'],
  ...['--unsure', 'none', '--next', 'none', ...more],
];

/** A task whose agent reports blocked, waiting for `more`; the tree after it. */
async function stuck(...more: string[]): Promise<{
  f: RunFleet;
  id: string;
  tree: () => Promise<TreeData>;
  node: () => Promise<TreeNode>;
}> {
  const f = await runFleet({ plain: true });
  writeFileSync(
    path.join(f.sessions, 'script.json'),
    JSON.stringify([{ when: ['job-go'], run: [blocked(...more)] }]),
  );
  const id = await give(f, 'job-go', 'notes');
  await runTask(f, id);
  expect((await f.ledger.task(id))?.state).toBe('blocked');
  const tree = async (): Promise<TreeData> =>
    JSON.parse(await ok(f.home, ['tree', '--json', '--folder', f.notes!])) as TreeData;
  return { f, id, tree, node: async () => (await tree()).nodes.find((one) => one.id === id)! };
}

describe('a blocked job in the tree', () => {
  it('that names nothing to wait for is blocked and to decide, until it is dropped', async () => {
    const { f, id, tree, node } = await stuck();
    expect(await node()).toMatchObject({
      state: 'failed',
      blocked: true,
      toDecide: true,
      failure: 'no key to the shop',
    });
    const [said] = (await tree()).toDecide.filter((one) => one.task === id);
    expect(said?.text).toContain('is blocked (no key to the shop): retry it or drop it');
    const wait = await cli(f.home, ['wait', id.slice(-8)]);
    expect(wait.code).not.toBe(0);
    expect(wait.stdout).toContain(`antctl task ${id.slice(-8)} retry|drop`);
    await ok(f.home, ['task', id.slice(-8), 'drop']);
    expect(await node()).toMatchObject({ state: 'stopped', toDecide: false });
  }, 60_000);

  it('that waits for a time is queued and says until when', async () => {
    const { tree, id, node } = await stuck('--waits-for', 'time +2h');
    const one = await node();
    expect(one).toMatchObject({ state: 'queued', toDecide: false });
    expect(one.why).toMatch(/^blocked · waits until \d{4}-/);
    expect((await tree()).toDecide.filter((item) => item.task === id)).toEqual([]);
  }, 60_000);

  it('that waits for a message says from whom', async () => {
    const { node } = await stuck('--waits-for', 'message you');
    expect(await node()).toMatchObject({
      state: 'queued',
      why: 'blocked · waits for a message from you',
    });
  }, 60_000);
});
