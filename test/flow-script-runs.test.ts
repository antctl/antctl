// Runs of flows written as scripts (FR-18.52–FR-18.61; ADR-0035 points 19–25): the driver and the
// ledger together, with no model. Each test plays the agents by hand: a call's task gets a run, and a
// reply is read and recorded as the runner does. The script itself runs in its real process, from the
// build. The rules of a script are in flow-script-rules.test.ts, joining in flow-script-copies.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { valueOf, type ScriptCall } from '../src/flows/script/calls.js';
import { ScriptDriver } from '../src/flows/script/drive.js';
import { readReply } from '../src/flows/script/reply.js';
import { Turns } from '../src/flows/script/turns.js';
import type { FlowRunRow, Ledger, ScriptCallRow, ScriptOptions } from '../src/ledger/ledger.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { core, fleet, ok } from './goal-helpers.js';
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
          source: `[[step]]\nid = "only"\nwho = "${LANE}"\n`,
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
