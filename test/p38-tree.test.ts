// P38: who started whom (`antctl tree --json`), questions that climb the tree (`request` with no
// addressee, `answer --up`), the recursive stop, the tokens formatter and the UI's pure model.
import { describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import { tokenCount, tokensPhrase, tokensText } from '../src/scorecard/tokens.js';
import type { TreeData, TreeNode, TreeRoot } from '../src/tree/build.js';
import { below, herdrStateOf, rowsOf, stopScope } from '../src/ui/model.js';
import { assign, fleet, liveRun, ok, withCore } from './goal-helpers.js';

describe('tokens, never money (P38 point 9)', () => {
  it('counts input, output and cache writes, and leaves the cache reads out', () => {
    expect(
      tokenCount({ input: 1_000, output: 300, cache_write: 200, cache_read: 9_000, cost_usd: 1 }),
    ).toBe(1_500);
    expect(tokenCount({})).toBe(0);
  });

  it('shows 950, 1.2k, 41k, 1.2M', () => {
    expect(tokensText(950)).toBe('950');
    expect(tokensText(1_234)).toBe('1.2k');
    expect(tokensText(41_000)).toBe('41k');
    expect(tokensText(1_200_000)).toBe('1.2M');
    expect(tokensPhrase(41_000)).toBe('41k tokens');
  });
});

const session = {
  id: 's',
  tool: 'x',
  pid: 1,
  name: 'one',
  started: '',
  ended: null,
  lastActive: '',
  alive: true,
  left: null,
};
const ROOT = {
  id: 'session:s',
  kind: 'session',
  label: 'one',
  session,
  current: true,
  process: null,
  folder: '/work',
  latest: '',
} as unknown as TreeRoot;

const node = (id: string, parent: string | null, extra: Partial<TreeNode> = {}): TreeNode => ({
  id,
  parent,
  agent: id,
  title: id,
  model: 'haiku',
  tool: 'claude',
  state: 'working',
  asks: null,
  after: null,
  started: null,
  ended: null,
  tokens: 0,
  run: null,
  why: null,
  path: '',
  result: null,
  kind: 'task',
  root: ROOT.id,
  flow: null,
  running: extra.state === undefined || extra.state === 'working',
  waitsForYou: false,
  toDecide: false,
  ...extra,
});

const data = (nodes: TreeNode[], extra: Partial<TreeData> = {}): TreeData => ({
  folder: '/work',
  now: '2026-12-18T10:00:00Z',
  session: null,
  roots: [ROOT],
  nodes,
  flows: [],
  counts: { flowRuns: 0, questions: 0 },
  questions: [],
  toDecide: [],
  history: [],
  ...extra,
});

describe('the UI model (P38 point 6)', () => {
  const tree = data([
    node('a', null),
    node('b', 'a'),
    node('c', 'b', { state: 'done' }),
    node('d', null, { state: 'stopped' }),
  ]);

  it('lists the session, its state groups, then the agents as a tree, folded branches closed', () => {
    const W = 'group:session:s:working';
    const D = 'group:session:s:done';
    expect(rowsOf(tree, new Set()).map((r) => r.id)).toEqual([ROOT.id, W, 'a', 'b', 'c', D, 'd']);
    expect(rowsOf(tree, new Set(['a'])).map((r) => r.id)).toEqual([ROOT.id, W, 'a', D, 'd']);
    expect(rowsOf(tree, new Set([ROOT.id])).map((r) => r.id)).toEqual([ROOT.id]);
    const row = rowsOf(tree, new Set()).find((r) => r.id === 'a')!;
    expect(row).toMatchObject({ kids: 1, below: 2, depth: 2 });
  });

  it('finds everything under an agent, and what Stop would end', () => {
    expect(below(tree, 'a').map((n) => n.id)).toEqual(['b', 'c']);
    expect(stopScope(tree, 'a')).toMatchObject({ under: 1 });
    expect(stopScope(tree, 'd')).toBeUndefined();
  });

  it('tells Herdr working, blocked or idle (P38 point 10, P46 point 5)', () => {
    expect(herdrStateOf(tree)).toBe('working');
    expect(herdrStateOf(data([node('d', null, { state: 'done' })]))).toBe('idle');
    const asked = data([node('a', null, { state: 'asking', running: false })], {
      roots: [],
      questions: [
        {
          id: 'q',
          from: 'a',
          to: 'you',
          session: null,
          text: '?',
          chain: [],
          options: null,
          asked: '',
        },
      ],
    });
    expect(herdrStateOf(asked)).toBe('blocked');
    // A question for you is not blocked while a session of the project is open.
    expect(herdrStateOf({ ...asked, roots: [ROOT] })).not.toBe('blocked');
  });
});

describe('who started whom, questions up the tree and the whole-branch stop (P38)', () => {
  it('records parents, routes a question up one level at a time, and stops the branch', async () => {
    const home = await fleet(['ana', 'bo']);
    const top = await assign(home, ['ana', '--task', 'lead']);
    const topRun = await liveRun(home, 'person:ana', { task: top });
    // A task an agent starts has that agent's task as its parent.
    const mid = (
      JSON.parse(await ok(home, ['assign', 'bo', '--task', 'sub', '--json'], topRun.env)) as {
        id: string;
      }
    ).id;

    const shown = JSON.parse(await ok(home, ['tree', '--json', '--folder', home])) as TreeData;
    expect(Object.keys(shown).sort()).toEqual(
      [
        'counts',
        'flows',
        'folder',
        'history',
        'nodes',
        'now',
        'project',
        'questions',
        'roots',
        'session',
        'toDecide',
      ].sort(),
    );
    const byId = new Map(shown.nodes.map((n) => [n.id, n]));
    expect(byId.get(top)).toMatchObject({ parent: null, title: 'lead' });
    expect(byId.get(mid)).toMatchObject({ parent: top, title: 'sub' });
    for (const key of ['state', 'agent', 'model', 'started', 'ended', 'tokens', 'run', 'asks']) {
      expect(byId.get(top), key).toHaveProperty(key);
    }

    // A question with no addressee goes to the agent that started the asker, then up with --up.
    const midRun = await liveRun(home, 'person:bo', { task: mid });
    const asked = await withCore(home, (ledger) =>
      ledger.as(runCaller(midRun.identity)).raiseRequest({ question: 'which one?' }),
    );
    expect(asked.toTask).toBe(top);
    const up = JSON.parse(
      await ok(home, ['answer', asked.id.slice(-8), '--up', '--json'], topRun.env),
    ) as { to: string; chain: string[] };
    expect(up.to).toBe('main');
    expect(up.chain).toEqual([top]);
    const after = await withCore(home, (ledger) => ledger.request(asked.id));
    expect(after).toMatchObject({ state: 'open', toTask: null });
    // At the top your session answers, and the asker gets the answer.
    const answered = await ok(home, ['answer', asked.id.slice(-8), 'the first', '--json']);
    expect(JSON.parse(answered)).toMatchObject({ state: 'answered', answer: 'the first' });

    // Stop on the top task asks for the run of the one under it to end too.
    await ok(home, ['stop', top.slice(-8)]);
    await withCore(home, async (ledger) => {
      const stopped = (await ledger.history({ type: 'run.stop' })).map(
        (row) => (row.body as { run: string }).run,
      );
      expect(stopped).toEqual(expect.arrayContaining([midRun.run, topRun.run]));
    });
  }, 60_000);
});
