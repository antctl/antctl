// Runs of flows written as scripts (FR-18.52–FR-18.61; ADR-0035 points 19–25): the driver and the
// ledger together, with no model. Each test plays the agents by hand: a call's task gets a run, and a
// reply is read and recorded as the runner does. The script itself runs in its real process, from the
// build. The rules of a script are in flow-script-rules.test.ts, joining in flow-script-copies.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { dispatch } from '../src/daemon/dispatch.js';
import { workGoesOn } from '../src/flows/run.js';
import { valueOf, waitsUntil, type ScriptCall } from '../src/flows/script/calls.js';
import { ScriptDriver } from '../src/flows/script/drive.js';
import { readReply } from '../src/flows/script/reply.js';
import { budgetWait, mayWrite, Turns } from '../src/flows/script/turns.js';
import {
  QUOTA_EVENTS,
  WORK_EVENTS,
  type FlowRunRow,
  type Ledger,
  type ScriptCallRow,
  type ScriptOptions,
} from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { endTask } from '../src/runs/end.js';
import { endLeftoverRuns } from '../src/runs/leftovers.js';
import { recordReport } from '../src/runs/runner.js';
import { agentOfOwner, scriptByAgent } from '../src/runs/start.js';
import { ledgerFile } from '../src/home/home.js';
import type { TreeNode } from '../src/tree/build.js';
import { runWaiting } from '../src/tree/flow-rows.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { assign, core, fleet, ok } from './goal-helpers.js';
import { envWith, tempDir } from './helpers.js';
import { answerReport, endEntry, LANE } from './p26-helpers.js';
import { git, scratchRepo } from './repo-helpers.js';
import { cli } from './work-helpers.js';

// The replay starts `worker.js` beside it, which only the build has.
const built = vi.hoisted(() => new URL('../dist/flows/script/replay.js', import.meta.url).href);
vi.mock('../src/flows/script/replay.js', () => import(built) as never);

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

interface Play {
  home: string;
  ledger: Ledger;
  /** Lets the driver look once, until it is done with what it found. */
  pass(): Promise<void>;
  /** A new driver, as after a restart of the helper: it remembers nothing. */
  restart(): void;
  start(source: string, options?: Partial<ScriptOptions>, more?: Start): Promise<FlowRunRow>;
  /** The latest entry of a step, by its name. */
  call(run: string, step: string): Promise<ScriptCallRow>;
  /** The steps at work now, by name. */
  open(run: string): Promise<string[]>;
  /** An agent replies `text`. */
  reply(run: string, step: string, text: string): Promise<void>;
  /** A command ends with `exit`. */
  exit(run: string, step: string, exit: number, text?: string): Promise<void>;
  state(run: string): Promise<FlowRunRow>;
  result(run: string): Promise<string | undefined>;
}
interface Start {
  input?: string;
  project?: string;
}

async function play(names: string[] = []): Promise<Play> {
  const home = await fleet(names);
  const ledger = await core(home);
  closers.push(() => ledger.close());
  const noHooks = tempDir();
  const driver = (): ScriptDriver =>
    new ScriptDriver({
      ledger,
      home,
      log: () => undefined,
      poke: () => undefined,
      settings: () => DEFAULT_SETTINGS,
      git: () => ({ env: envWith({}) as Record<string, string>, noHooks }),
      clean: async () => undefined,
      start: async (name, project, part) => {
        const started = await ledger.startFlow({
          flow: name,
          // A flow named middle is a script with a part of its own.
          ...(name === 'middle'
            ? { source: `return (await part('other')).answer;`, script: { atOnce: 0 } }
            : { source: `[[step]]\nid = "only"\nwho = "${LANE}"\n` }),
          input: part.input,
          project,
          parentEntry: part.parentEntry,
          fromTask: part.fromTask,
        });
        return started.run.id;
      },
    });
  let current = driver();
  const call = async (run: string, step: string): Promise<ScriptCallRow> => {
    const calls = (await ledger.scriptState(run))!.calls;
    const found = calls.find((one) => one.step === step);
    if (!found)
      throw new Error(`no step ${step}; there are ${calls.map((one) => one.step).join()}`);
    return found;
  };
  const entryOf = async (run: string, step: string) =>
    (await ledger.flowEntry((await call(run, step)).entry))!;
  return {
    home,
    ledger,
    async pass() {
      await current.pass();
      await current.settled();
    },
    restart() {
      current = driver();
    },
    async start(source, options = {}, more = {}) {
      const { run } = await ledger.startFlow({
        flow: 's',
        source,
        input: more.input ?? 'go',
        project: more.project ?? null,
        script: { atOnce: 0, ...options },
      });
      return run;
    },
    call,
    async open(run) {
      const calls = (await ledger.scriptState(run))!.calls;
      return calls.filter((one) => one.answer === null).map((one) => one.step);
    },
    async reply(run, step, text) {
      const entry = await entryOf(run, step);
      const read = readReply(text, (await call(run, step)).call);
      if (read.answer === undefined) throw new Error(`no answer in it: ${read.problem}`);
      await ledger.recordFlowOutputs(entry.id, read.outputs);
      await endEntry(ledger, entry, {
        reason: 'report',
        report: answerReport(read.answer, { summary: read.summary }),
      });
    },
    async exit(run, step, exit, text = '') {
      const entry = await entryOf(run, step);
      await ledger.recordFlowOutputs(entry.id, [{ name: 'printed', kind: 'text', value: text }]);
      await endEntry(ledger, entry, { reason: 'finished', command: true, exit, tail: text });
    },
    async state(run) {
      return (await ledger.flowRun(run))!;
    },
    async result(run) {
      return (await ledger.flowOutputs(run)).filter((one) => one.name === 'result').at(-1)?.value;
    },
  };
}

const agent = (label: string, more = ''): string =>
  `agent('do ${label}', { who: '${LANE}', label: '${label}'${more} })`;

describe('a run of a script', () => {
  it('enters its calls as steps with a task each, goes on as they end, and ends with what it returns', async () => {
    const p = await play();
    const { id } = await p.start(
      `const [a, b] = await all([${agent('a')}, ${agent('b')}]); return a + b + await ${agent('c')};`,
    );
    await p.pass();
    expect(await p.open(id)).toEqual(['a', 'b']);
    expect((await p.ledger.task((await p.call(id, 'a')).task))!.state).toBe('queued');
    await p.reply(id, 'b', 'B');
    await p.pass();
    expect(await p.open(id)).toEqual(['a']);
    await p.reply(id, 'a', 'A');
    await p.pass();
    expect(await p.open(id)).toEqual(['c']);
    await p.reply(id, 'c', 'C');
    await p.pass();
    expect(await p.state(id)).toMatchObject({ state: 'ended', driver: 'script' });
    expect(await p.result(id)).toBe('ABC');
  });

  it('makes no call twice after a restart of the helper', async () => {
    const p = await play();
    const { id } = await p.start(`const a = await ${agent('a')}; return a + await ${agent('b')};`);
    await p.pass();
    p.restart();
    await p.pass();
    await p.reply(id, 'a', 'A');
    p.restart();
    await p.pass();
    p.restart();
    await p.pass();
    const entries = await p.ledger.flowEntries(id);
    expect(entries.map((one) => one.step)).toEqual(['a', 'b']);
  });

  it('tries an agent that broke once more, then gives the script null', async () => {
    const p = await play();
    const { id } = await p.start(`return (await ${agent('a')}) === null ? 'none' : 'some';`);
    await p.pass();
    const breaks = async (): Promise<void> => {
      const entry = (await p.ledger.flowEntry((await p.call(id, 'a')).entry))!;
      await endEntry(p.ledger, entry, { reason: 'stuck', why: 'it broke' });
    };
    await breaks();
    const { task, answer } = await p.call(id, 'a');
    expect(answer).toBeNull();
    expect((await p.ledger.task(task))!.state).toBe('queued');
    await breaks();
    expect((await p.call(id, 'a')).answer).toBe('error');
    expect(await p.ledger.runs(task)).toHaveLength(2);
    await p.pass();
    expect(await p.result(id)).toBe('none');
  });

  it('takes no report for an answer that never came, when the helper went in between', async () => {
    const p = await play();
    const { id } = await p.start(`return (await ${agent('a')}) === null ? 'none' : 'some';`);
    await p.pass();
    // As after any other fault it is tried once more, then the script gets null.
    for (const answer of [null, 'error']) {
      const { task } = await p.call(id, 'a');
      const run = await p.ledger.startRun({
        task,
        kind: 'task',
        lane: LANE,
        why: 'test',
        effort: 'low',
        agent: 'bare',
        holder: { pid: 2_000_000_001, startedAt: 1 },
      });
      await recordReport(
        p.ledger,
        { run: run.id, task, runKind: 'task', turn: 1, agent: 'bare' },
        answerReport('done'),
        'command',
      );
      await endLeftoverRuns({
        ledger: p.ledger,
        home: p.home,
        isAlive: () => Promise.resolve(false),
      });
      expect((await p.call(id, 'a')).answer).toBe(answer);
    }
    await p.pass();
    expect(await p.result(id)).toBe('none');
  });

  it('gives a command as its exit code and text, whatever it was', async () => {
    const p = await play();
    const { id } = await p.start(`return cmd('npm test', { label: 'test' });`);
    await p.pass();
    await p.exit(id, 'test', 3, 'two failed');
    await p.pass();
    expect(JSON.parse((await p.result(id))!)).toEqual({ ok: false, exit: 3, text: 'two failed' });
  });

  it('drops who is still at work once another was first', async () => {
    const p = await play();
    const { id } = await p.start(`return first([${agent('a')}, ${agent('b')}]);`);
    await p.pass();
    await p.reply(id, 'b', 'B');
    await p.pass();
    expect(await p.result(id)).toBe('B');
    const lost = await p.call(id, 'a');
    expect(lost.answer).toBe('dropped');
    expect((await p.ledger.task(lost.task))!.state).toBe('dropped');
  });

  it('asks you, and takes any words where no answers are named', async () => {
    const p = await play();
    const { id } = await p.start(
      `const it = await ask('which colour?', { label: 'colour' }); return it.answer + '/' + it.note;`,
    );
    await p.pass();
    await p.ledger.answerFlowStep(id, 'dark green', undefined, 'like the door');
    await p.pass();
    expect(await p.result(id)).toBe('dark green/like the door');
  });

  it('goes on by itself with `after` and `then`', async () => {
    const p = await play();
    const { id } = await p.start(
      `return ask('go?', { label: 'go', answers: ['yes', 'no'], after: '1s', then: 'no' });`,
    );
    await p.pass();
    const { entry } = await p.call(id, 'go');
    expect((await p.ledger.flowEntry(entry))!.dueAt).not.toBeNull();
    await p.ledger.timeoutEntry(entry);
    await p.pass();
    expect(JSON.parse((await p.result(id))!)).toEqual({ answer: 'no', note: null, byItself: true });
  });

  it('gives the same tables when the ledger is rebuilt from history', async () => {
    const p = await play();
    const { id } = await p.start(
      `const a = open('${LANE}', { label: 'ann' }); await a.say('1'); log('one'); await a.say('2'); return cmd('x');`,
    );
    await p.pass();
    await p.reply(id, 'ann', 'I');
    await p.pass();
    await p.reply(id, 'ann-2', 'II');
    await p.pass();
    const before = await p.ledger.scriptState(id);
    expect(before!.calls.map((one) => one.step)).toEqual(['ann', 'ann-2', 'cmd']);
    await p.ledger.rebuild();
    expect(await p.ledger.scriptState(id)).toEqual(before);
    await p.exit(id, 'cmd', 0);
    await p.pass();
    expect((await p.state(id)).state).toBe('ended');
  });
});

describe('a script that can’t go on', () => {
  it('is held with why and everything done kept; a repaired one asks for nothing again', async () => {
    const p = await play();
    const { id } = await p.start(`const a = await ${agent('a')}; return a.b.c;`);
    await p.pass();
    await p.reply(id, 'a', 'A');
    await p.pass();
    expect(await p.state(id)).toMatchObject({ state: 'held' });
    expect((await p.state(id)).why).toMatch(/line 1/);
    await p.ledger.changeScript(id, {
      source: `const a = await ${agent('a')}; return a + '!';`,
      how: 'repair',
      why: 'a typo',
    });
    await p.pass();
    expect(await p.result(id)).toBe('A!');
    expect(await p.ledger.flowEntries(id)).toHaveLength(1);
  });

  it('names a model nobody has instead of starting anything', async () => {
    const p = await play();
    const { id } = await p.start(`return agent('x', { who: 'claude-code/haikuu' });`);
    await p.pass();
    expect((await p.state(id)).state).toBe('held');
    expect((await p.state(id)).why).toContain('did you mean "claude-code/haiku"');
    expect(await p.ledger.flowEntries(id)).toEqual([]);
  });

  it('takes what an agent finished while it was held', async () => {
    const p = await play();
    const { id } = await p.start(
      `const b = ${agent('b')}; const a = await ${agent('a')}; if (a === 'bad') throw new Error('bad'); return b;`,
    );
    await p.pass();
    await p.reply(id, 'a', 'bad');
    await p.pass();
    expect((await p.state(id)).state).toBe('held');
    await p.reply(id, 'b', 'B');
    expect((await p.call(id, 'b')).answer).toBe('done');
    expect((await p.state(id)).state).toBe('held');
  });
});

describe('a plan that changes while it runs', () => {
  it('goes on from here with another script, what was done as its `before`', async () => {
    const p = await play();
    const { id } = await p.start(`await ${agent('a')}; return ${agent('b')};`);
    await p.pass();
    await p.reply(id, 'a', 'A');
    await p.ledger.changeScript(id, {
      source: `const was = before.map((one) => one.step + '=' + one.value).join(); return was + ' ' + await ${agent('new')};`,
      how: 'goOn',
    });
    await p.pass();
    expect(await p.open(id)).toEqual(['new']);
    await p.reply(id, 'new', 'N');
    await p.pass();
    expect(await p.result(id)).toBe('a=A N');
    expect((await p.state(id)).epoch).toBe(1);
  });

  const DOUBTED = `const a = await ${agent('a')}; return a + await ${agent('b')};`;

  it('wakes its lead on a doubt, takes the new script, and tells you in one line', async () => {
    const p = await play();
    const { id } = await p.start(DOUBTED, { mayChange: true, lead: LANE });
    await p.pass();
    await p.reply(id, 'a', 'A\nDOUBT: b is not needed');
    await p.pass();
    // While the lead thinks, nothing new starts.
    expect(await p.open(id)).toEqual(['lead']);
    const lead = await p.call(id, 'lead');
    expect(lead.call.tools).toBe('read');
    expect(lead.call.text).toContain('b is not needed');
    await p.reply(
      id,
      'lead',
      "```js\nreturn 'short ' + before[0].value;\n```\nDECISION: new script\nWHY: b adds nothing",
    );
    await p.pass();
    await p.pass();
    expect(await p.result(id)).toBe('short A');
    const told = await p.ledger.history({ type: 'flow.told' });
    expect(told).toHaveLength(1);
    expect((told[0]!.body as { why: string }).why).toContain('b adds nothing');
  });

  it('goes on as planned when the lead says so, and asks it only once about one doubt', async () => {
    const p = await play();
    const { id } = await p.start(DOUBTED, { mayChange: true, lead: LANE });
    await p.pass();
    await p.reply(id, 'a', 'A\nDOUBT: is this right?');
    await p.pass();
    await p.reply(id, 'lead', 'DECISION: go on\nWHY: it is');
    await p.pass();
    await p.pass();
    expect(await p.open(id)).toEqual(['b']);
  });

  it('leaves the plan alone when nobody may change it', async () => {
    const p = await play();
    const { id } = await p.start(DOUBTED, { lead: LANE });
    await p.pass();
    await p.reply(id, 'a', 'A\nDOUBT: b is not needed');
    await p.pass();
    expect(await p.open(id)).toEqual(['b']);
  });

  it('is changed by its lead at most three times', async () => {
    const p = await play();
    const doubted = (n: number): string => `await ${agent(`w${n}`)}; return ${agent('last')};`;
    const { id } = await p.start(doubted(0), { mayChange: true, lead: LANE });
    for (let n = 0; n < DEFAULT_SETTINGS.flows.maxChanges; n++) {
      await p.pass();
      await p.reply(id, `w${n}`, 'x\nDOUBT: wrong');
      await p.pass();
      const lead = (await p.open(id))[0]!;
      expect(lead).toMatch(/^lead/);
      await p.reply(
        id,
        lead,
        `\`\`\`js\n${doubted(n + 1)}\n\`\`\`\nDECISION: new script\nWHY: again`,
      );
      await p.pass();
    }
    await p.pass();
    await p.reply(id, 'w3', 'x\nDOUBT: wrong');
    await p.pass();
    expect(await p.open(id)).toEqual(['last']);
    expect((await p.state(id)).epoch).toBe(3);
  });
});

describe('the check a run was started with', () => {
  it('runs when the script is done, and the run ends only when it passes', async () => {
    const p = await play();
    const { id } = await p.start(`return ${agent('a')};`, { check: 'npm test' });
    await p.pass();
    await p.reply(id, 'a', 'A');
    await p.pass();
    expect(await p.open(id)).toEqual(['check']);
    expect((await p.state(id)).state).toBe('running');
    await p.exit(id, 'check', 0);
    await p.pass();
    expect(await p.result(id)).toBe('A');
  });

  it('holds the run when it fails, also when the lead wants to stop there', async () => {
    const p = await play();
    const { id } = await p.start(`return ${agent('a')};`, {
      check: 'npm test',
      mayChange: true,
      lead: LANE,
    });
    await p.pass();
    await p.reply(id, 'a', 'A');
    await p.pass();
    await p.exit(id, 'check', 1, 'one failed');
    await p.pass();
    expect(await p.open(id)).toEqual(['lead']);
    await p.reply(id, 'lead', 'DECISION: stop\nWHY: good enough');
    await p.pass();
    const run = await p.state(id);
    expect(run.state).toBe('held');
    expect(run.why).toContain('npm test');
    expect(await p.result(id)).toBeUndefined();
  });
});

describe('parts of your flows in a script', () => {
  it('takes one step of a flow as its file has it', async () => {
    const p = await play();
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(
      path.join(p.home, 'flows', 'app.toml'),
      '[[step]]\nid = "click"\ncmd = "npx playwright test"\nfor = "clicks"\n',
    );
    const { id } = await p.start(`return (await part('app/click')).answer;`);
    await p.pass();
    const snapshot = await p.ledger.flowSnapshot(id);
    expect(snapshot.steps[0]!.actor).toEqual({ kind: 'cmd', command: 'npx playwright test' });
    await p.exit(id, 'click', 0);
    await p.pass();
    expect(await p.result(id)).toBe('pass');
  });

  it('tells you once of a time limit in such a step that can’t be read', async () => {
    const p = await play();
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(
      path.join(p.home, 'flows', 'app.toml'),
      '[[step]]\nid = "click"\ncmd = "npx playwright test"\ntimeout = { after = "soon", then = "end" }\n',
    );
    for (let n = 0; n < 2; n += 1) {
      const { id } = await p.start(`return (await part('app/click')).answer;`);
      await p.pass();
      await p.exit(id, 'click', 0);
      await p.pass();
      expect(await p.result(id)).toBe('pass');
    }
    const told = await p.ledger.history({ type: 'flow.told' });
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told[0]!.body)).toContain('step `click` of flow app runs with 24 hours');
  });

  it('runs a whole flow as a run of its own, whose end is the step’s answer', async () => {
    const p = await play();
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(path.join(p.home, 'flows', 'other.toml'), `[[step]]\nwho = "${LANE}"\n`);
    const { id } = await p.start(`return (await part('other', 'see to it')).answer;`);
    await p.pass();
    const inner = (await p.ledger.flowRuns()).find((one) => one.parentEntry !== null)!;
    expect(inner).toMatchObject({ flow: 'other', input: 'see to it' });
    // A second look starts no second one.
    p.restart();
    await p.pass();
    expect(await p.ledger.flowRuns()).toHaveLength(2);
    const entry = (await p.ledger.flowEntries(inner.id))[0]!;
    await endEntry(p.ledger, entry, { reason: 'report', report: answerReport('done') });
    const step = await p.call(id, 'other');
    // antctl did the step itself: its task is done with no run.
    expect((await p.ledger.task(step.task))!.state).toBe('done');
    expect(await p.ledger.runs(step.task)).toEqual([]);
    await p.pass();
    expect(await p.result(id)).toBe('done');
  });

  /** A run whose script waits for a whole flow, and that flow's run with its open step. */
  const withPart = async (p: Play, source: string) => {
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(path.join(p.home, 'flows', 'other.toml'), `[[step]]\nwho = "${LANE}"\n`);
    const { id } = await p.start(source);
    await p.pass();
    const inner = (await p.ledger.flowRuns()).find((one) => one.parentEntry !== null)!;
    return { id, inner, step: (await p.ledger.flowEntries(inner.id))[0]! };
  };

  it('stops with the run it is a part of, and none starts after that', async () => {
    const p = await play();
    const { id, inner, step } = await withPart(p, `return (await part('other')).answer;`);
    const { cancelled } = await p.ledger.stopFlow(id);
    expect(cancelled).toContain(step.task);
    expect((await p.state(id)).state).toBe('ended');
    expect((await p.state(inner.id)).state).toBe('ended');
    expect((await p.ledger.task(step.task))!.state).toBe('cancelled');
    await expect(
      p.ledger.startFlow({
        flow: 'late',
        source: `return 1;`,
        parentEntry: inner.parentEntry!,
        script: { atOnce: 0 },
      }),
    ).rejects.toThrow(/is over/);
  });

  it('stops with one that is a part of a part, the outer one first', async () => {
    const p = await play();
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(path.join(p.home, 'flows', 'middle.js'), `return (await part('other')).answer;`);
    const { id, inner: middle } = await withPart(p, `return (await part('middle')).answer;`);
    for (let n = 0; n < 5 && (await p.ledger.flowRuns()).length < 3; n += 1) await p.pass();
    const runs = await p.ledger.flowRuns();
    expect(runs, JSON.stringify(await p.state(middle.id))).toHaveLength(3);
    const inner = runs.find((one) => one.id !== id && one.id !== middle.id)!;
    await p.ledger.stopFlow(id);
    for (const one of [id, middle.id, inner.id]) expect((await p.state(one)).state).toBe('ended');
    // Nothing of an inner one moved an outer one on.
    expect(await p.ledger.flowEntries(middle.id)).toHaveLength(1);
    expect((await p.ledger.flowRun(middle.id))!.why).toContain('cancelled');
    for (const one of runs) expect((await p.ledger.goal(one.goal))!.state).toBe('cancelled');
  });

  it('stops when another was first', async () => {
    const p = await play();
    const { id, inner, step } = await withPart(
      p,
      `const got = await first([part('other'), wait('30m')]); return got.waited;`,
    );
    const live = await p.ledger.startRun({
      task: step.task,
      kind: 'task',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
    await p.ledger.timeoutEntry((await p.call(id, 'wait')).entry);
    await p.pass();
    expect(await p.result(id)).toBe('30m');
    expect((await p.state(inner.id)).state).toBe('ended');
    expect((await p.ledger.pendingStops()).map((one) => one.run)).toEqual([live.id]);
  });

  it('names a flow there is not', async () => {
    const p = await play();
    const { id } = await p.start(`return part('nothing/here');`);
    await p.pass();
    expect((await p.state(id)).why).toContain(`there's no flow "nothing"`);
  });
});

describe('who works when (FR-18.58)', () => {
  /** Starts a run of a step's task, as the dispatcher would, and leaves it at work. */
  async function atWork(p: Play, run: string, step: string): Promise<void> {
    const task = (await p.ledger.task((await p.call(run, step)).task))!;
    await p.ledger.as(coreCaller()).startRun({
      task: task.id,
      kind: 'task',
      lane: task.lane ?? LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
  }
  const why = async (p: Play, run: string, step: string): Promise<string | undefined> =>
    (await Turns.read(p.ledger)).why((await p.ledger.task((await p.call(run, step)).task))!);

  it('readers side by side, writers one after another, a shared one beside them', async () => {
    const p = await play();
    const { id } = await p.start(
      `return all([${agent('r1')}, ${agent('r2')}, ${agent('w1', ", tools: 'edit'")}, ${agent('w2', ", tools: 'edit'")}, ${agent('s', ", tools: 'edit', shared: true")}, cmd('npm test', { label: 'test' })]);`,
    );
    await p.pass();
    await atWork(p, id, 'r1');
    await atWork(p, id, 'w1');
    expect(await why(p, id, 'r2')).toBeUndefined();
    expect(await why(p, id, 's')).toBeUndefined();
    expect(await why(p, id, 'w2')).toMatch(/waits for its turn in the folder: w1/);
    expect(await why(p, id, 'test')).toMatch(/waits for its turn in the folder: w1/);
  });

  it('at most so many at once, a flow that is a part counted with the run it is in', async () => {
    const p = await play();
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(path.join(p.home, 'flows', 'other.toml'), `[[step]]\nwho = "${LANE}"\n`);
    const { id } = await p.start(
      `return all([${agent('a')}, ${agent('b')}, part('other', 'x')]);`,
      { atOnce: 2 },
    );
    await p.pass();
    await atWork(p, id, 'a');
    const inner = (await p.ledger.flowRuns()).find((one) => one.parentEntry !== null)!;
    const task = (await p.ledger.flowEntries(inner.id))[0]!.task;
    const of = async (): Promise<string | undefined> =>
      (await Turns.read(p.ledger)).why((await p.ledger.task(task))!);
    expect(await of()).toBeUndefined();
    await atWork(p, id, 'b');
    expect(await of()).toMatch(/at once: 2/);
  });
});

describe('joining copies in a run', () => {
  it('waits for who writes in the folder, then gives the script what was joined', async () => {
    const p = await play();
    const { repo } = scratchRepo({ 'a.txt': 'a\n' });
    await ok(p.home, ['project', 'add', 'shop', repo]);
    const { id } = await p.start(
      `const w = ${agent('w', ", tools: 'edit'")}; const c = await ${agent('c', ", tools: 'edit', copy: true")}; const m = await merge([c]); return [m.merged, m.files, await w];`,
      {},
      { project: 'shop' },
    );
    await p.pass();
    // The copy as a run of the step makes it, with work in it.
    const made = await p.call(id, 'c');
    const base = git(repo, 'rev-parse', 'HEAD');
    const dir = path.join(tempDir(), 'c');
    git(repo, 'worktree', 'add', '--quiet', '-b', 'c', dir, base);
    writeFileSync(path.join(dir, 'made.txt'), 'made\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'work');
    await p.ledger.recordWorktree('worktree.created', {
      path: dir,
      task: made.task,
      project: 'shop',
      branch: 'c',
      base,
      kind: 'task',
      snapshot: true,
    } as never);
    await p.reply(id, 'c', 'C');
    const writer = (await p.ledger.task((await p.call(id, 'w')).task))!;
    const live = await p.ledger.as(coreCaller()).startRun({
      task: writer.id,
      kind: 'task',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
    await p.pass();
    await p.pass();
    expect((await p.call(id, 'merge')).answer).toBeNull();
    expect(git(repo, 'status', '--porcelain')).toBe('');
    await p.ledger.recordFlowOutputs((await p.call(id, 'w')).entry, [
      { name: 'answer', kind: 'text', value: 'W' },
    ]);
    await p.ledger.as(coreCaller()).endRun(live.id, { reason: 'finished', task: 'done' });
    await p.pass();
    await p.pass();
    const merged = await p.call(id, 'merge');
    expect(merged.answer).toBe('done');
    const value = valueOf({
      call: merged.call as ScriptCall,
      step: 'merge',
      answer: 'done',
      source: 'report',
      raw: '',
      outputs: (await p.ledger.flowOutputs(id)).filter((one) => one.entry === merged.entry),
    });
    expect(value).toEqual({ merged: ['c'], conflicts: [], files: ['made.txt'] });
    expect(git(repo, 'status', '--porcelain')).toBe('?? made.txt');
  });
});

describe('the commands', () => {
  it('check a script, refuse one that can’t run, and list your parts', async () => {
    const home = await fleet(['ana']);
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    const good = path.join(home, 'flows', 'two.js');
    writeFileSync(good, "// for: asks ana\nreturn agent(input, { who: 'ana' });\n");
    expect(await ok(home, ['flow', 'check', 'two'])).toMatch(/two/);
    expect(await ok(home, ['flow', 'parts'])).toContain('two: asks ana.');
    const bad = path.join(tempDir(), 'bad.js');
    writeFileSync(bad, "const a = ;\nreturn agent('x', { who: 'ana' });\n");
    const refused = await cli(home, ['flow', 'start', '-f', bad]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/line 1/);
  });
});

describe('a wait (FR-18.52)', () => {
  const entryOf = async (p: Play, run: string, step: string) =>
    (await p.ledger.flowEntry((await p.call(run, step)).entry))!;

  it('is a step nobody does, its end fixed once, and it ends done with what it waited', async () => {
    const p = await play();
    const { id } = await p.start(`return await wait('5m');`);
    const before = Date.now();
    await p.pass();
    const first = await entryOf(p, id, 'wait');
    expect(Date.parse(first.dueAt!) - before).toBeGreaterThanOrEqual(5 * 60_000 - 1000);
    expect(Date.parse(first.dueAt!) - before).toBeLessThan(6 * 60_000);
    // A new helper replays it: the same step, the same end.
    p.restart();
    await p.pass();
    expect(await p.ledger.flowEntries(id)).toHaveLength(1);
    expect((await entryOf(p, id, 'wait')).dueAt).toBe(first.dueAt);
    expect(await p.ledger.dueEntries(new Date().toISOString())).toEqual([]);
    const later = new Date(Date.parse(first.dueAt!) + 1).toISOString();
    expect((await p.ledger.dueEntries(later)).map((one) => one.step)).toEqual(['wait']);
    await p.ledger.timeoutEntry(first.id);
    expect(await entryOf(p, id, 'wait')).toMatchObject({ answer: 'done', source: 'report' });
    expect((await p.ledger.task(first.task))!.state).toBe('done');
    await p.pass();
    expect(JSON.parse((await p.result(id))!)).toEqual({ waited: '5m' });
  });

  it('limits time with `first`: whichever ends first, the other is dropped', async () => {
    const p = await play();
    const source = `const got = await first([cmd('npm test', { label: 'test' }), wait('10m')]); return got.waited ?? got.text;`;
    const quick = await p.start(source);
    await p.pass();
    await p.exit(quick.id, 'test', 0, 'all passed');
    await p.pass();
    expect(await p.result(quick.id)).toBe('all passed');
    const lost = await entryOf(p, quick.id, 'wait');
    expect(lost.answer).toBe('dropped');
    expect((await p.ledger.task(lost.task))!.state).toBe('dropped');

    const slow = await p.start(source);
    await p.pass();
    await p.ledger.timeoutEntry((await entryOf(p, slow.id, 'wait')).id);
    await p.pass();
    expect(await p.result(slow.id)).toBe('10m');
    expect((await entryOf(p, slow.id, 'test')).answer).toBe('dropped');
  });

  it.each([
    { reason: 'stopped', task: 'awaiting-assigner' },
    { reason: 'interrupted', task: 'queued' },
  ] as const)(
    'gives up the task of a command it stopped, whose run ends $reason after the flow did',
    async ({ reason, task }) => {
      const p = await play();
      const { id } = await p.start(
        `const got = await first([cmd('npm test', { label: 'test' }), wait('10m')]); return got.waited;`,
      );
      await p.pass();
      const test = await entryOf(p, id, 'test');
      const run = await p.ledger.startRun({
        task: test.task,
        kind: 'command',
        lane: 'cmd/local',
        why: 'test',
        effort: 'low',
        agent: 'bare',
      });
      await p.ledger.timeoutEntry((await entryOf(p, id, 'wait')).id);
      await p.pass();
      expect((await p.state(id)).state).toBe('ended');
      await p.ledger.endRun(run.id, { reason, task });
      expect((await p.ledger.task(test.task))!.state).toBe('dropped');
      expect(await p.ledger.orphanedAssigners(-1000)).toEqual([]);
    },
  );

  it('works inside `all` and in a loop, each wait a step of its own', async () => {
    const p = await play();
    const { id } = await p.start(
      `await all([wait('1m'), wait('2m')]); await wait('1m'); return 'over';`,
    );
    await p.pass();
    expect(await p.open(id)).toEqual(['wait', 'wait-2']);
    for (const step of ['wait-2', 'wait']) {
      await p.ledger.timeoutEntry((await entryOf(p, id, step)).id);
    }
    await p.pass();
    expect(await p.open(id)).toEqual(['wait-3']);
    await p.ledger.timeoutEntry((await entryOf(p, id, 'wait-3')).id);
    await p.pass();
    expect(await p.result(id)).toBe('over');
  });

  it('works in a flow that is a part', async () => {
    const p = await play();
    mkdirSync(path.join(p.home, 'flows'), { recursive: true });
    writeFileSync(path.join(p.home, 'flows', 'pause.js'), `return await wait('3m');`);
    const driver = new ScriptDriver({
      ledger: p.ledger,
      home: p.home,
      log: () => undefined,
      poke: () => undefined,
      settings: () => DEFAULT_SETTINGS,
      git: () => ({ env: {}, noHooks: tempDir() }),
      clean: async () => undefined,
      start: async (name, project, part) => {
        const started = await p.ledger.startFlow({
          flow: name,
          source: `return await wait('3m');`,
          project,
          parentEntry: part.parentEntry,
          fromTask: part.fromTask,
          script: { atOnce: 0 },
        });
        return started.run.id;
      },
    });
    const pass = async (): Promise<void> => {
      await driver.pass();
      await driver.settled();
    };
    const { id } = await p.start(`const got = await part('pause'); return got.answer;`);
    await pass();
    await pass();
    const inner = (await p.ledger.flowRuns()).find((one) => one.id !== id)!;
    await p.ledger.timeoutEntry((await entryOf(p, inner.id, 'wait')).id);
    await pass();
    await pass();
    expect(await p.result(id)).toBe('done');
  });

  it('is no work that limits are checked for; an agent beside it is', async () => {
    const p = await play();
    await p.start(`return wait('1d');`);
    await p.pass();
    expect(await p.ledger.tasksIn(['queued'])).toHaveLength(1);
    expect(await workGoesOn(p.ledger)).toBe(false);
    await p.start(`return ${agent('a')};`);
    await p.pass();
    expect(await workGoesOn(p.ledger)).toBe(true);
  });

  it('takes no turn in the folder and no place at work', async () => {
    const p = await play();
    const { id } = await p.start(`return all([wait('1m'), ${agent('w', ", tools: 'edit'")}]);`, {
      atOnce: 1,
    });
    await p.pass();
    const flow = await p.ledger.flowSnapshot(id);
    const step = flow.steps.find((one) => one.id === 'wait')!;
    expect(mayWrite(step, 'full')).toBe(false);
    const writer = (await p.ledger.task((await p.call(id, 'w')).task))!;
    expect(await (await Turns.read(p.ledger)).why(writer)).toBeUndefined();
  });

  it('ends with `flow stop`, and goes on counting while the run is held', async () => {
    const p = await play();
    const stopped = await p.start(`return await wait('1h');`);
    await p.pass();
    const entry = await entryOf(p, stopped.id, 'wait');
    await p.ledger.stopFlow(stopped.id);
    expect((await p.ledger.task(entry.task))!.state).toBe('cancelled');
    const later = new Date(Date.now() + 2 * 3_600_000).toISOString();
    expect(await p.ledger.dueEntries(later)).toEqual([]);

    const held = await p.start(
      `const b = wait('1h'); const a = await ${agent('a')}; if (a === 'bad') throw new Error('bad'); return b;`,
    );
    await p.pass();
    await p.reply(held.id, 'a', 'bad');
    await p.pass();
    expect((await p.state(held.id)).state).toBe('held');
    expect((await p.ledger.dueEntries(later)).map((one) => one.run)).toEqual([held.id]);
  });

  it('is dropped by a change of the script, and asked again from now', async () => {
    const p = await play();
    const { id } = await p.start(`return await wait('5m');`);
    await p.pass();
    const old = await entryOf(p, id, 'wait');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await p.ledger.changeScript(id, {
      source: `const w = await wait('5m'); return w;`,
      how: 'repair',
    });
    expect((await p.ledger.flowEntry(old.id))!.answer).toBe('dropped');
    expect((await p.ledger.task(old.task))!.state).toBe('dropped');
    await p.pass();
    expect(await p.open(id)).toEqual(['wait-2']);
    const again = await entryOf(p, id, 'wait-2');
    expect(Date.parse(again.dueAt!)).toBeGreaterThan(Date.parse(old.dueAt!));
    // From here on: the dropped ones are not among what was done before.
    await p.ledger.changeScript(id, { source: `return String(before.length);`, how: 'goOn' });
    await p.pass();
    expect(await p.result(id)).toBe('0');
  });

  it('refuses what is no time', async () => {
    const p = await play();
    const { id } = await p.start(`return await wait('a while');`);
    await p.pass();
    expect((await p.state(id)).why).toContain("wait takes a time like '30s'");
  });

  it('is shown as waiting until a time of day', async () => {
    const p = await play();
    const { id } = await p.start(`return await wait('5m');`);
    await p.pass();
    const until = waitsUntil((await entryOf(p, id, 'wait')).dueAt!);
    const shown = await cli(p.home, ['flow', 'show', id]);
    expect(shown.stdout).toContain(`wait 5m: ${until}`);
    expect(shown.stdout.split('\n')[0]).toContain(until);
    expect(shown.stdout).not.toContain('joins copies');
    expect(shown.stdout).not.toContain('no tokens recorded');
    expect((await cli(p.home, ['flow', 'runs'])).stdout).toContain(until);
  });
});

describe('a script held at its most steps', () => {
  it('gets as many again from `go`, as often as it takes', async () => {
    const p = await play();
    const { id } = await p.start(
      `return all(Array.from({ length: 2005 }, (_, i) => wait((i + 1) + 's')));`,
    );
    await p.pass();
    expect((await p.state(id)).why).toContain('it made 1000 calls');
    expect(await p.ledger.flowEntries(id)).toHaveLength(1000);
    await p.ledger.answerFlowStep(id, 'go');
    await p.pass();
    expect((await p.state(id)).why).toContain('it made 2000 calls');
    await p.ledger.answerFlowStep(id, 'go');
    await p.pass();
    expect((await p.state(id)).state).toBe('running');
    expect(await p.ledger.flowEntries(id)).toHaveLength(2005);
  }, 300_000);
});

describe('a budget (FR-18.52)', () => {
  /** An agent's step ends well, its run having used `amounts`. */
  async function spends(p: Play, run: string, step: string, amounts: Record<string, number>) {
    const entry = (await p.ledger.flowEntry((await p.call(run, step)).entry))!;
    const goal = (await p.state(run)).goal;
    await p.ledger.recordFlowOutputs(entry.id, [{ name: 'answer', kind: 'text', value: 'ok' }]);
    const ended = await endEntry(p.ledger, entry, {
      reason: 'report',
      report: answerReport('done'),
    });
    await p.ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: ended,
        task: entry.task,
        lane: LANE,
        pool: 'claude-plan',
        goal,
        unit: 'tokens',
        source: 'reported',
        amounts,
      },
    });
  }
  const gate = async (p: Play, run: string, step: string): Promise<string | undefined> =>
    budgetWait(p.ledger, (await p.ledger.task((await p.call(run, step)).task))!);
  const THREE = `await ${agent('a')}; await ${agent('b')}; await ${agent('c')}; return 'over';`;

  it('counts no cached reads, here and in what is shown', async () => {
    const p = await play();
    const { id } = await p.start(THREE, { budget: 1000 });
    await p.pass();
    await spends(p, id, 'a', {
      input: 100,
      output: 20,
      cache_write: 30,
      cache_read: 50_000,
      cost_usd: 1,
    });
    expect((await p.ledger.flowCost(id)).tokens).toBe(150);
    expect(await p.ledger.scriptBudget(id)).toMatchObject({ limit: 1000, used: 150 });
    const shown = await cli(p.home, ['flow', 'show', id]);
    expect(shown.stdout.split('\n')[1]).toContain('150 tokens of a budget of 1k');
    expect((await cli(p.home, ['flow', 'runs'])).stdout).toContain('150 tokens');
    await p.ledger.rebuild();
    expect((await p.ledger.flowCost(id)).tokens).toBe(150);
  });

  it('starts no new agent once used up, holds the run, and `go` gives as much again', async () => {
    const p = await play();
    const { id } = await p.start(
      `await all([${agent('a')}, ${agent('b')}]); await cmd('npm test', { label: 'test' }); await ${agent('c')}; return 'over';`,
      { budget: 1000 },
    );
    await p.pass();
    const b = (await p.ledger.task((await p.call(id, 'b')).task))!;
    await p.ledger.as(coreCaller()).startRun({
      task: b.id,
      kind: 'task',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
    await spends(p, id, 'a', { input: 1200 });
    // `b` still works: nothing is held yet, though nothing new would start.
    expect(await gate(p, id, 'a')).toContain('budget');
    expect((await p.state(id)).state).toBe('running');
    const entry = (await p.ledger.flowEntry((await p.call(id, 'b')).entry))!;
    const run = (await p.ledger.runs(b.id))[0]!;
    await recordReport(
      p.ledger,
      { run: run.id, task: b.id, runKind: 'task', turn: 1, agent: 'bare' },
      answerReport('done'),
      'command',
    );
    const harness = p.ledger.as(coreCaller());
    const state = await endTask(harness, run, 'report', {
      report: answerReport('done'),
      interruptionsInARow: 2,
    });
    await harness.endRun(run.id, {
      reason: 'report',
      ...(state === undefined ? {} : { task: state }),
      detail: {},
    });
    expect((await p.ledger.flowEntry(entry.id))!.answer).toBe('done');
    await p.pass();
    // A command costs nothing and goes on.
    expect(await gate(p, id, 'test')).toBeUndefined();
    await p.exit(id, 'test', 0);
    await p.pass();
    expect(await gate(p, id, 'c')).toContain('1.2k tokens used');
    expect(await p.state(id)).toMatchObject({ state: 'held' });
    expect((await p.state(id)).why).toContain('`go` gives 1k more');
    // The budget is the run's: a new helper knows it, and `go` adds to what is used.
    p.restart();
    await p.pass();
    await p.ledger.answerFlowStep(id, 'go');
    expect(await p.ledger.scriptBudget(id)).toMatchObject({ limit: 2200, used: 1200 });
    expect(await gate(p, id, 'c')).toBeUndefined();
    await p.pass();
    await spends(p, id, 'c', { input: 100 });
    await p.pass();
    expect(await p.result(id)).toBe('over');
  });

  it('counts the flows that are parts of the run', async () => {
    const p = await play();
    const { id } = await p.start(`return ${agent('a')};`, { budget: 500 });
    await p.pass();
    const parent = (await p.call(id, 'a')).entry;
    const inner = await p.ledger.startFlow({
      flow: 'inner',
      source: `return ${agent('i')};`,
      parentEntry: parent,
      script: { atOnce: 0 },
    });
    await p.pass();
    await spends(p, inner.run.id, 'i', { input: 600, cache_read: 9000 });
    expect(await p.ledger.scriptBudget(inner.run.id)).toMatchObject({ run: id, used: 600 });
    expect((await p.ledger.flowCost(id)).tokens).toBe(600);
    expect(await gate(p, id, 'a')).toContain('budget');
    expect((await p.state(id)).state).toBe('held');
  });

  it('keeps the dispatcher from starting an agent', async () => {
    const p = await play();
    await p.ledger.setLaneStates([{ lane: LANE, installed: true }]);
    const { id } = await p.start(THREE, { budget: 100 });
    await p.pass();
    await spends(p, id, 'a', { input: 200 });
    await p.pass();
    const started: string[] = [];
    const result = await dispatch({
      home: p.home,
      homedir: homedir(),
      env: process.env,
      settings: DEFAULT_SETTINGS,
      ledger: p.ledger,
      host: {} as never,
      receiver: {} as never,
      loader: new PartsLoader({ home: p.home }),
      start: async ({ task }) => {
        started.push(task.id);
        throw new Error('nothing should start');
      },
    });
    expect(started).toEqual([]);
    expect(result.held.map((one) => one.why)).toEqual([
      'the budget of its flow is used up (200 tokens used)',
    ]);
    expect((await p.state(id)).state).toBe('held');
  });

  it('is refused for a flow of steps, and for a number that is none', async () => {
    const home = await fleet([]);
    const file = path.join(tempDir(), 'two.toml');
    writeFileSync(file, `[[step]]\nid = "a"\nwho = "${LANE}"\n`);
    const steps = await cli(home, ['flow', 'start', '-f', file, '--budget', '2M']);
    expect(steps.code).not.toBe(0);
    expect(steps.stderr).toContain('takes no --budget');
    const dry = await cli(home, ['flow', 'start', '-f', file, '--budget', '2M', '--dry-run']);
    expect(dry.code).toBe(steps.code);
    expect(dry.stderr).toContain('takes no --budget');
    const bad = await cli(home, ['flow', 'start', '-f', file, '--budget', 'lots']);
    expect(bad.stderr).toContain("isn't a number of tokens");
  });
});

describe('under `stop --all`, and a wait that is stopped', () => {
  const entryOf = async (p: Play, run: string, step: string) =>
    (await p.ledger.flowEntry((await p.call(run, step)).entry))!;

  it('goes no further after a wait until `resume`, then by itself; stop and answer work', async () => {
    const p = await play();
    const waits = await p.start(`await wait('5m'); return 'over';`);
    const other = await p.start(`await wait('1h');`);
    const held = await p.start(
      `const a = await ${agent('a')}; if (a === 'bad') throw new Error('bad'); return a;`,
    );
    await p.pass();
    await p.reply(held.id, 'a', 'bad');
    await p.pass();
    expect((await p.state(held.id)).state).toBe('held');
    await p.ledger.setHold();
    await p.ledger.timeoutEntry((await entryOf(p, waits.id, 'wait')).id);
    p.restart();
    await p.pass();
    expect(await p.state(waits.id)).toMatchObject({ state: 'running' });
    expect(await p.result(waits.id)).toBeUndefined();
    await p.ledger.stopFlow(other.id);
    expect((await p.state(other.id)).state).toBe('ended');
    await p.ledger.answerFlowStep(held.id, 'go');
    await p.pass();
    // Gone on, but its script is only run again after `resume`.
    expect((await p.state(held.id)).state).toBe('running');
    await p.ledger.liftHold();
    await p.pass();
    expect(await p.result(waits.id)).toBe('over');
    expect((await p.state(held.id)).state).toBe('held');
  });

  it('gives nothing when stopped before its time, so it wins no `first`', async () => {
    const p = await play();
    const { id } = await p.start(
      `const got = await first([cmd('npm test', { label: 'test' }), wait('10m')]); return got.waited ?? got.text;`,
    );
    await p.pass();
    const { task } = await entryOf(p, id, 'wait');
    await p.ledger.moveTask(task, 'dropped', 'not wanted');
    await p.pass();
    expect(await p.open(id)).toEqual(['test']);
    await p.exit(id, 'test', 0, 'all passed');
    await p.pass();
    expect(await p.result(id)).toBe('all passed');
  });

  it('shows the earliest of several waits, also one before midnight', () => {
    const early = new Date(2026, 11, 29, 23, 55).toISOString();
    const late = new Date(2026, 11, 30, 0, 10).toISOString();
    const steps = [late, early].map((until) => ({ flow: { answer: null, until } }));
    const run = { state: 'running' } as FlowRunRow;
    expect(runWaiting(run, steps as unknown as TreeNode[], undefined)).toBe(waitsUntil(early));
  });
});

describe('a budget and the work an agent hands out', () => {
  it('lets a job start while an agent of the run works; none once it is held, until `go`', async () => {
    const p = await play(['ana']);
    await p.ledger.setLaneStates([{ lane: LANE, installed: true }]);
    const { id } = await p.start(`await all([${agent('a')}, ${agent('b')}]); return 'over';`, {
      budget: 100,
    });
    await p.pass();
    const goal = (await p.state(id)).goal;
    const harness = p.ledger.as(coreCaller());
    const usage = async (run: string, task: string): Promise<void> => {
      await p.ledger.append({
        type: QUOTA_EVENTS.usage,
        body: {
          run,
          task,
          lane: LANE,
          pool: 'claude-plan',
          goal,
          unit: 'tokens',
          source: 'reported',
          amounts: { input: 200 },
        },
      });
    };
    const startOf = async (task: string): Promise<string> =>
      (
        await harness.startRun({
          task,
          kind: 'task',
          lane: LANE,
          why: 'test',
          effort: 'low',
          agent: 'bare',
        })
      ).id;
    const bTask = (await p.call(id, 'b')).task;
    const b = await startOf(bTask);
    const aTask = (await p.call(id, 'a')).task;
    const a = await startOf(aTask);
    await usage(a, aTask);
    await harness.endRun(a, { reason: 'report', task: 'done', detail: {} });
    const started: string[] = [];
    const runs = new Map<string, string>();
    const pass = () =>
      dispatch({
        home: p.home,
        homedir: homedir(),
        env: process.env,
        settings: DEFAULT_SETTINGS,
        ledger: p.ledger,
        host: {} as never,
        receiver: {} as never,
        loader: new PartsLoader({ home: p.home }),
        start: async ({ task }) => {
          started.push(task.id);
          const run = await harness.startRun({
            task: task.id,
            lane: LANE,
            why: 'test',
            effort: 'low',
            ...agentOfOwner(task.owner!),
          });
          runs.set(task.id, run.id);
          return { run, done: Promise.resolve() };
        },
      });
    const job = (text: string): Promise<string> =>
      assign(p.home, ['ana', '--goal', goal, '--task', text, '--done-when', 'done']);
    const first = await job('one');
    await pass();
    expect(started).toContain(first);
    expect((await p.state(id)).state).toBe('running');

    // A wake of the goal is at work: the run isn't held under it.
    await harness.endRun(b, { reason: 'report', task: 'done', detail: {} });
    await harness.endRun(runs.get(first)!, { reason: 'report', task: 'done', detail: {} });
    const wake = await harness.startRun({
      kind: 'wake',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'person:ana',
    });
    await p.ledger.append({ type: WORK_EVENTS.runContext, body: { run: wake.id, goal } });
    expect(await p.ledger.holdForBudget(id)).toBe(false);
    await harness.endRun(wake.id, { reason: 'report', detail: {} });

    started.length = 0;
    const second = await job('two');
    const result = await pass();
    expect(started).not.toContain(second);
    expect((await p.state(id)).state).toBe('held');
    expect(result.held.find((one) => one.task === second)?.why).toContain('budget');
    const asWake = { flowEntry: null, lane: null, goal };
    expect(await budgetWait(p.ledger, asWake)).toContain('budget');

    await p.ledger.answerFlowStep(id, 'go');
    expect(await budgetWait(p.ledger, asWake)).toBeUndefined();
    await pass();
    expect(started).toContain(second);
  });
});

// Last: it loads the modules anew, which the tests before it must not see.
describe('a ledger that has read no flow yet', () => {
  it('goes on from a hold with a ledger that has read no flow yet', async () => {
    const p = await play();
    const { id } = await p.start(`throw new Error('no');`);
    await p.pass();
    expect((await p.state(id)).state).toBe('held');
    vi.resetModules();
    const fresh = await import('../src/ledger/ledger.js');
    const callers = await import('../src/cli/caller.js');
    const ledger = await fresh.openLedger(ledgerFile(p.home), { caller: callers.coreCaller() });
    closers.push(() => ledger.close());
    expect((await ledger.scriptGoOn(id, 'go', 'you')).state).toBe('running');
  });
});

it('an agent’s change of a script makes it the agent’s, yours makes it yours again', async () => {
  const p = await play();
  const { id } = await p.start(`return ${agent('a')};`);
  await p.pass();
  const byAgent = async (label: string): Promise<boolean> => {
    await p.pass();
    return scriptByAgent(p.ledger, (await p.ledger.task((await p.call(id, label)).task))!);
  };
  expect(await byAgent('a')).toBe(false);
  await p.ledger.changeScript(id, { source: `return ${agent('b')};`, how: 'goOn', lead: 'x' });
  expect(await byAgent('b')).toBe(true);
  await p.ledger.changeScript(id, { source: `return ${agent('c')};`, how: 'goOn' });
  expect(await byAgent('c')).toBe(false);
});
