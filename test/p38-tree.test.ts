// P38: who started whom (`antctl tree --json`), questions that climb the tree (`request` with no
// addressee, `answer --up`), the recursive stop, the tokens formatter and the UI's pure model.
// Covers FR-09.37, FR-10.28, FR-17.16, FR-17.19, FR-17.22, FR-17.25, FR-17.32.
import { describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import { questionLine } from '../src/cli/here.js';
import { tokenCount, tokensPhrase, tokensText } from '../src/scorecard/tokens.js';
import type { TreeData, TreeNode, TreeRoot } from '../src/tree/build.js';
import {
  below,
  headerFacts,
  headerLine,
  heldReason,
  herdrStateOf,
  lookOf,
  nextWaiting,
  questionWords,
  rootBadges,
  rootSummary,
  rowsOf,
  secondLine,
  stopScope,
} from '../src/ui/model.js';
import { treeLines } from '../src/ui/tree-lines.js';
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

describe('how ended agents and steps read in the tree', () => {
  const flowInfo = (answer: string | null = null): TreeNode['flow'] => ({
    run: 'run',
    name: 'ship',
    step: 'check',
    pass: 1,
    n: 1,
    seq: 1,
    actor: null,
    answer,
    command: null,
    output: null,
    outputFile: null,
    branch: null,
    waitingFor: null,
    answers: null,
    question: null,
    summary: null,
    input: null,
  });
  const step = (id: string, state: TreeNode['state'], answer: string | null = null): TreeNode =>
    node(id, 'run', { kind: 'flow-step', state, flow: flowInfo(answer) });
  const textOf = (tree: TreeData, id: string): string => {
    const row = rowsOf(tree, new Set()).find((r) => r.id === id)!;
    return lookOf(tree, row).text;
  };
  const secondOf = (extra: Partial<TreeNode>): string => {
    const tree = data([node('a', null, extra)]);
    return secondLine(
      tree,
      rowsOf(tree, new Set()).find((r) => r.id === 'a')!,
    );
  };

  it('says how an agent ended, and nothing of the kind while it works', () => {
    const tree = data([
      node('a', null, { state: 'done' }),
      node('b', null, { state: 'failed' }),
      node('c', null, { state: 'stopped' }),
      node('d', null, { state: 'done', blocked: true }),
      node('e', null),
    ]);
    expect(['a', 'b', 'c', 'd', 'e'].map((id) => textOf(tree, id))).toEqual([
      '→ done',
      '→ failed',
      '→ stopped',
      '→ blocked',
      '',
    ]);
  });

  it('shows a step by its answer, else by error or stopped, and a flow run by neither', () => {
    const tree = data([
      node('run', null, { kind: 'flow-run', state: 'done', flow: flowInfo() }),
      step('s1', 'done', 'pass'),
      step('s2', 'failed'),
      step('s3', 'stopped'),
    ]);
    expect(['run', 's1', 's2', 's3'].map((id) => textOf(tree, id))).toEqual([
      '',
      '→ pass',
      '→ error',
      '→ stopped',
    ]);
  });

  it('gives why it failed, and what is to decide, on the second line', () => {
    const failure = 'the command exited with 1';
    const failed = secondOf({ state: 'failed', failure });
    expect(failed).toContain(failure);
    expect(failed).not.toContain('to decide');
    const open = secondOf({ state: 'failed', failure, toDecide: true });
    expect(open).toContain(`to decide · ${failure}`);
    expect(secondOf({ state: 'done', toDecide: true })).toContain('to decide');
    expect(secondOf({ state: 'done' })).not.toContain('to decide');
  });

  const drawn = (tree: TreeData, width: number): string[] => {
    const lines = treeLines(tree, rowsOf(tree, new Set()), '', width, 100, 0).map((line) =>
      line.map((seg) => seg.t).join(''),
    );
    for (const line of lines) expect([...line].length, line).toBeLessThanOrEqual(width);
    return lines;
  };

  it('draws an agent with its short id and its title without the leading goal', () => {
    const id = 'task-0000abcd1234';
    const short = data([node(id, null, { agent: 'ana', title: 'GOAL: fix it' })]);
    const wide = drawn(short, 120).find((line) => line.includes('ana'))!;
    expect(wide).toContain('ana abcd1234  fix it');
    expect(wide).not.toMatch(/goal:/i);

    const title = 'rewrite the whole of the settings reader so it says which line is wrong';
    const long = data([node(id, null, { agent: 'ana', title })]);
    const lines = drawn(long, 60);
    const at = lines.findIndex((line) => line.includes('ana'));
    expect(lines[at]).toContain('rewrite');
    expect(lines[at]).not.toContain('abcd1234');
    expect(lines[at + 1]).toContain('abcd1234');
  });

  it('counts work that waits for its turn as queued, on a session as in the header', () => {
    const queued = { state: 'queued' as const, running: false };
    const tree = data([
      node('run', null, { kind: 'flow-run', running: false, flow: flowInfo() }),
      node('s1', 'run', { kind: 'flow-step', flow: flowInfo(), ...queued }),
      node('a', null, queued),
      node('b', null),
      node('b1', 'b', queued),
    ]);
    expect(headerFacts(tree)).toMatchObject({ working: 1, queued: 3 });
    expect(rootBadges(tree, ROOT.id)).toMatchObject({ working: 1, queued: 2, total: 3 });
    expect(secondLine(tree, rowsOf(tree, new Set())[0]!)).toContain('1 working · 2 queued');
  });

  it('writes one as one: `1 waits for you`, `1 agent`', () => {
    const asks = { state: 'asking' as const, running: false, waitsForYou: true };
    const words = (nodes: TreeNode[]): string => {
      const tree = data(nodes);
      const root = rowsOf(tree, new Set())[0]!;
      const header = headerLine(tree, '/work', new Date(), 200, true).line;
      return [
        secondLine(tree, root),
        header.map((seg) => seg.t).join(''),
        rootSummary(tree, ROOT).find((kv) => kv.label === 'under it')!.value,
      ].join('\n');
    };
    const one = words([node('a', null, asks)]);
    expect(one.match(/1 waits for you/g)).toHaveLength(2);
    expect(one).toContain('1 agent: 1 asking');
    const two = words([node('a', null, asks), node('b', null, asks)]);
    expect(two.match(/2 wait for you/g)).toHaveLength(2);
    expect(two).toContain('2 agents: 2 asking');
  });

  it('names the command that starts a stopped helper in the header, where there is room (FR-17.11)', () => {
    const header = (width: number, daemon: boolean): string =>
      headerLine(data([node('a', null)]), '/work', new Date(), width, daemon, undefined, true)
        .line.map((seg) => seg.t)
        .join('');
    expect(header(140, false)).toContain('⚠ helper off: antctl daemon --detach');
    expect(header(60, false)).toMatch(/⚠ helper off {2}\[ Setup \]/);
    expect(header(140, true)).not.toContain('helper');
  });

  it('names who asks a question: an agent, a step of a flow, or a held flow', () => {
    const asked = (id: string, from: string): TreeData['questions'][number] => ({
      ...{ id, from, to: 'you', session: null, text: '', chain: [], options: null, asked: '' },
    });
    const tree = data(
      [
        node('run', null, { kind: 'flow-run', agent: 'flow ship', flow: flowInfo() }),
        node('s1', 'run', { kind: 'flow-step', agent: 'you', title: 'check', flow: flowInfo() }),
        node('ana', null),
      ],
      { questions: [asked('q-held', 'run'), asked('q-step', 's1'), asked('q-ana', 'ana')] },
    );
    const line = (id: string, task: string | null): string =>
      questionLine(
        { request: { id, task, question: 'Go on?' } } as Parameters<typeof questionLine>[0],
        tree,
      );
    expect(line('q-held', null)).toMatch(/^q-held from flow ship: Go on\?/);
    expect(line('q-step', 's1')).toMatch(/^q-step from step check of flow ship: Go on\?/);
    expect(line('q-ana', 'ana')).toMatch(/^q-ana from ana: Go on\?/);
  });

  it('says why a held run waits from its facts: the step that failed and its exit code', () => {
    const run = node('run', null, {
      kind: 'flow-run',
      state: 'asking',
      running: false,
      flow: {
        ...flowInfo()!,
        step: 'lint',
        waitingFor: 'held: the command exited with an error code at lint',
      },
    });
    const lint = node('s1', 'run', {
      kind: 'flow-step',
      state: 'done',
      failure: 'exit 3',
      flow: { ...flowInfo('error')!, step: 'lint', command: 'npm run lint' },
    });
    const tree = data([run, lint]);
    expect(heldReason(tree, run)).toBe('lint failed (exit 3)');
    expect(questionWords(tree, { from: 'run', text: 'flow ship holds' })).toBe(
      'ship #1: lint failed (exit 3)',
    );
  });

  it('jumps to the next row that waits for you, opening what is above it (the w key)', () => {
    const waits = (id: string, parent: string | null): TreeNode =>
      node(id, parent, { state: 'asking', running: false, waitsForYou: true });
    const tree = data([node('p', null), waits('w1', 'p'), waits('w2', null)]);
    const none = new Set<string>();
    const first = nextWaiting(tree, new Set([ROOT.id, 'p']), none, false, 0)!;
    expect(first.opened).toEqual(expect.arrayContaining([ROOT.id, 'p']));
    expect([...first.folded]).toEqual([]);
    expect(rowsOf(tree, first.folded).map((r) => r.id)).toContain(first.select);
    const second = nextWaiting(tree, none, none, false, 0, first.select)!;
    expect([first.select, second.select].sort()).toEqual(['w1', 'w2']);
    // After the last one comes the first again.
    expect(nextWaiting(tree, none, none, false, 0, second.select)!.select).toBe(first.select);
    // What waits for you can't be hidden away, so nothing hidden has to be shown for it.
    const hidden = nextWaiting(tree, none, new Set(['w1', 'w2']), false, 0)!;
    expect([hidden.select, hidden.showHidden]).toEqual([first.select, false]);
    expect(nextWaiting(data([node('a', null)]), none, none, false, 0)).toBeUndefined();
  });

  it('colours a bad end red and a good one green', () => {
    const tree = data([
      node('run', null, { kind: 'flow-run', flow: flowInfo() }),
      step('s1', 'done', 'pass'),
      step('s2', 'failed'),
      node('a', null, { state: 'done' }),
      node('b', null, { state: 'done', blocked: true }),
    ]);
    const segs = treeLines(tree, rowsOf(tree, new Set()), '', 120, 100, 0).flat();
    const tones = (answer: string): unknown[] =>
      segs.filter((seg) => seg.t.trim() === answer).map((seg) => seg.tone);
    expect(tones('→ error')).toEqual(['bad']);
    expect(tones('→ blocked')).toEqual(['bad']);
    expect(tones('→ pass')).toEqual(['ok']);
    expect(tones('→ done')).toEqual(['ok']);
    drawn(tree, 120);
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
