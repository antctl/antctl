// P27: the engine's fix pass (FR-18.19, FR-18.26, FR-18.36, FR-18.42–FR-18.48): per-step cost that adds
// up, the raw reply a stuck step keeps, the implied answer of a one-answer step, the follow-up for a
// question nobody can receive, the narrower needs-decision wording, resume on a loop (and its pure
// parts in src/flows/resume.ts), and the `changes` input. Real entry tasks run through `startTask`
// against a scripted fake tool (test/fixtures/p27-flow-tool.mjs): no model, no network.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFlow } from '../src/flows/check.js';
import type { EntryView, FlowSnapshot } from '../src/flows/engine.js';
import { parseFlow } from '../src/flows/parse.js';
import {
  changedInputs,
  inputHash,
  inputHashes,
  resumeBrief,
  resumedEntry,
  type ResumeInput,
} from '../src/flows/resume.js';
import { snapshotOf } from '../src/flows/version.js';
import { FLOW_EVENTS, WORK_EVENTS } from '../src/ledger/ledger.js';
import { tokensPhrase } from '../src/scorecard/tokens.js';
import { ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { startFlow } from './p26-helpers.js';
import { changesBaseOf } from '../src/flows/changes.js';
import { drive, FAKE_LANE, flowFleet, promptsOf } from './p27-helpers.js';
import { cli } from './work-helpers.js';

const L = FAKE_LANE;

describe('what a step gives', () => {
  it('is recorded before its report, so a stored report never stands without it', async () => {
    const f = await flowFleet();
    f.script(['The plan.\n\nANSWER: done\nSUMMARY: planned']);
    const { run } = await startFlow(
      f.ledger,
      `[[step]]\nid = "plan"\nwho = "${L}"\ngives = ["plan"]\n`,
    );
    await drive(f, run.id);
    const [output] = await f.ledger.history({ type: FLOW_EVENTS.output });
    const [report] = await f.ledger.history({ type: WORK_EVENTS.report });
    expect(output!.body).toMatchObject({ name: 'plan', value: 'The plan.' });
    expect(output!.seq).toBeLessThan(report!.seq);
    expect(await f.ledger.flowOutputs(run.id)).toHaveLength(1);
  });
});

describe('resume.ts: what changed since a step last ran (FR-18.47, P27 point 5)', () => {
  const text = (name: string, value: string): ResumeInput => ({
    name,
    kind: 'text',
    value,
    bytes: Buffer.byteLength(value, 'utf8'),
  });

  it('hashes an input by its value, a file by its path and size', () => {
    expect(inputHash(text('a', 'same'))).toBe(inputHash(text('b', 'same')));
    expect(inputHash(text('a', 'same'))).not.toBe(inputHash(text('a', 'other')));
    const file = { kind: 'file' as const, value: '/x/plan.md', bytes: 10 };
    expect(inputHash(file)).toBe(inputHash({ ...file }));
    expect(inputHash(file)).not.toBe(inputHash({ ...file, bytes: 11 }));
    expect(inputHashes([text('a', '1'), text('b', '2')])).toEqual({
      a: inputHash(text('a', '1')),
      b: inputHash(text('b', '2')),
    });
  });

  it('changedInputs returns the inputs whose hash differs, and one it has no hash for', () => {
    const inputs = [
      text('input', 'build it'),
      text('review', 'fix the null check'),
      text('new', 'n'),
    ];
    const before = inputHashes([text('input', 'build it'), text('review', 'old review')]);
    const now = inputHashes(inputs);
    expect(changedInputs(inputs, now, before).map((one) => one.name)).toEqual(['review', 'new']);
    expect(changedInputs(inputs, now, now)).toEqual([]);
    expect(changedInputs(inputs, now, {}).map((one) => one.name)).toEqual([
      'input',
      'review',
      'new',
    ]);
  });

  const step = snapshotOf(
    `[[step]]\nid = "build"\nwho = "x/y"\nanswers = ["done", "stuck-here"]\n`,
    't',
  ).steps[0]!;

  it('resumeBrief says the work came back, lists only the changed inputs and the answer lines', () => {
    const message = resumeBrief({
      step,
      changed: [text('review', 'Fix the null check.')],
      inlineMax: 1000,
      reportLines: ['Or run antctl report --answer.'],
    });
    expect(message).toContain('The work came back to the step "build".');
    expect(message).toContain('Your session so far still applies.');
    expect(message).toContain('These inputs changed since you last did the step:');
    expect(message).toContain('## review\nFix the null check.');
    expect(message).toContain('Answers: done, stuck-here, blocked, needs-decision.');
    expect(message).toContain('Or run antctl report --answer.');
    // No full brief: no step text, no answer template.
    expect(message).not.toContain('ANSWER: <');
  });

  it('with nothing changed says so; an input over inline_max is listed as a file', () => {
    expect(resumeBrief({ step, changed: [], inlineMax: 1000 })).toContain(
      'None of your inputs changed.',
    );
    const big = { name: 'changes', kind: 'text' as const, value: '/runs/changes.txt', bytes: 5000 };
    const listed = resumeBrief({ step, changed: [big], inlineMax: 100 });
    expect(listed).toContain('Read these files:');
    expect(listed).toContain('- changes: /runs/changes.txt');
    expect(listed).not.toContain('## changes');
  });

  describe('resumedEntry', () => {
    const flow = snapshotOf(
      `
[[step]]
id = "build"
who = "x/y"
resume = true

[[step]]
id = "review"
who = "x/y"
answers = ["pass", "fail"]
next = { pass = "end", fail = "build" }
`,
      't',
    );
    const make = (
      id: string,
      step: string,
      seq: number,
      from: string,
      via: string,
      pass = 1,
    ): EntryView & { seq: number } => ({
      id,
      step,
      pass,
      n: 1,
      fromEntry: from,
      via,
      errors: 0,
      seq,
    });
    const first = make('e1', 'build', 1, '', 'start');
    const rev = make('e2', 'review', 2, 'e1', 'done');
    const again = make('e3', 'build', 3, 'e2', 'fail');

    it('is the earlier entry of the step when a back edge brings the work to it', () => {
      expect(resumedEntry(flow, [first, rev, again], again)?.id).toBe('e1');
    });

    it('is none for a forward entry, a retry, or the first entry', () => {
      expect(resumedEntry(flow, [first, rev], rev)).toBeUndefined();
      expect(resumedEntry(flow, [first], first)).toBeUndefined();
      expect(
        resumedEntry(flow, [first, rev, { ...again, via: 'retry' }], { ...again, via: 'retry' }),
      ).toBeUndefined();
    });

    it('is none for a step with `resume` off (the default)', () => {
      const off: FlowSnapshot = {
        ...flow,
        steps: flow.steps.map((one) => ({ ...one, resume: false })),
      };
      expect(resumedEntry(off, [first, rev, again], again)).toBeUndefined();
    });

    it('takes the latest earlier entry of the step in the same pass, not one of another pass', () => {
      const old = make('e0', 'build', 0, '', 'start', 0);
      const second = make('e4', 'review', 4, 'e3', 'done');
      const third = make('e5', 'build', 5, 'e4', 'fail');
      expect(resumedEntry(flow, [old, first, rev, again, second, third], third)?.id).toBe('e3');
      // An entry of the same step in another pass is not the one resumed.
      const other = make('e6', 'build', 6, 'e5', 'fail', 2);
      expect(
        resumedEntry(flow, [old, first, rev, again, second, third, other], other),
      ).toBeUndefined();
    });
  });
});

describe('`flow check` and the `resume` key (FR-18.47)', () => {
  const FLOW = (step: string): string => `name = "r"\n\n[[step]]\nid = "s"\n${step}\n`;

  it('warns on `resume` set on a cmd step, a you step or a session step, and not on a lane step', () => {
    const known = { lanes: ['x/y'], persons: [] as string[], processes: [] as string[] };
    const findings = (step: string) =>
      checkFlow(parseFlow(FLOW(step), 'r.toml'), known as never).filter(
        (one) => one.key === 'resume',
      );
    const cmd = findings('cmd = "true"\nresume = true');
    expect(cmd).toHaveLength(1);
    expect(cmd[0]).toMatchObject({ level: 'warning', step: 's' });
    expect(cmd[0]!.what).toContain('only applies to a step run by a lane, person or process');
    expect(cmd[0]!.fix).toContain('remove `resume`');
    expect(findings('who = "you"\nresume = true')).toHaveLength(1);
    expect(findings('who = "x/y"\nresume = true')).toEqual([]);
    expect(findings('who = "x/y"\nresume = "yes"').map((one) => one.level)).toEqual(['error']);
  });

  it('the command prints the warning and still exits 0', async () => {
    const f = await flowFleet();
    const file = path.join(tempDir(), 'r.toml');
    writeFileSync(file, FLOW('cmd = "true"\nresume = true'));
    const result = await cli(f.home, ['flow', 'check', '-f', file, '--json']);
    expect(result.code, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      warnings: number;
      errors: number;
      findings: { key?: string; level: string }[];
    };
    expect(parsed.errors).toBe(0);
    expect(parsed.findings.some((one) => one.key === 'resume' && one.level === 'warning')).toBe(
      true,
    );
  });
});

describe('the cost of each step adds up to the flow run (FR-18.36, FR-18.42)', () => {
  it('`flow show --json` entries add up to `flow runs` and the flow run cost, follow-up included', async () => {
    const f = await flowFleet();
    const source = `
[[step]]
id = "one"
who = "${L}"
answers = ["pass", "fail"]

[[step]]
id = "two"
who = "${L}"

[[step]]
id = "three"
who = "${L}"
`;
    // `one` forgets its ANSWER line at first, so it costs a second turn: the follow-up.
    f.script([
      'I looked at it.',
      'ANSWER: pass\nSUMMARY: ok',
      'ANSWER: done\nSUMMARY: two',
      'ANSWER: done\nSUMMARY: three',
    ]);
    const { run } = await startFlow(f.ledger, source, { input: 'cost it' });
    const outcomes = await drive(f, run.id);
    expect(outcomes.map((one) => one.outcome?.reason)).toEqual(['report', 'report', 'report']);
    expect((await f.ledger.flowRun(run.id))!.state).toBe('ended');

    const shown = JSON.parse(await ok(f.home, ['flow', 'show', run.id, '--json'])) as {
      cost: string;
      entries: {
        step: string;
        cost: {
          money: number;
          tokens: { input: number; cached: number; output: number };
          turns: number;
          followUps: number;
          wallMs: number | null;
          usage: boolean;
        };
      }[];
    };
    expect(shown.entries.map((one) => one.step)).toEqual(['one', 'two', 'three']);
    // Each entry has its own money and tokens; the follow-up is counted in the step that needed it.
    expect(shown.entries[0]!.cost).toMatchObject({ turns: 2, followUps: 1, usage: true });
    expect(shown.entries[1]!.cost).toMatchObject({ turns: 1, followUps: 0 });
    for (const entry of shown.entries) {
      expect(entry.cost.money).toBeGreaterThan(0);
      expect(entry.cost.tokens.input).toBeGreaterThan(0);
      expect(entry.cost.tokens.output).toBeGreaterThan(0);
      expect(entry.cost.wallMs).not.toBeNull();
    }
    const money = shown.entries.reduce((sum, one) => sum + one.cost.money, 0);
    const tokens = shown.entries.reduce(
      (sum, one) => sum + one.cost.tokens.input + one.cost.tokens.cached + one.cost.tokens.output,
      0,
    );
    const runs = JSON.parse(await ok(f.home, ['flow', 'runs', '--json'])) as {
      runs: {
        cost: { money: number; tokens: number };
        tokens: { input: number; cached: number; output: number };
      }[];
    };
    const total = runs.runs[0]!;
    expect(total.cost.money).toBeCloseTo(money, 6);
    expect(total.tokens.input + total.tokens.cached + total.tokens.output).toBe(tokens);
    expect(total.cost.tokens).toBe(tokens);
    expect((await f.ledger.flowCost(run.id)).money).toBeCloseTo(money, 6);
    expect(shown.cost).toBe(tokensPhrase((await f.ledger.flowCost(run.id)).tokens));
  }, 120_000);
});

describe('a one-answer step takes its one answer (FR-18.44, FR-18.19, P27 point 4)', () => {
  it('no ANSWER line on a one-answer step ends `done`, implied, with no follow-up', async () => {
    const f = await flowFleet();
    const source = `
[[step]]
id = "work"
who = "${L}"
gives = ["out"]
`;
    f.script(['I did the work and I am sure about it.']);
    const { run } = await startFlow(f.ledger, source);
    const outcomes = await drive(f, run.id);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.outcome?.reason).toBe('report');
    const [entry] = await f.ledger.flowEntries(run.id);
    expect(entry).toMatchObject({ step: 'work', answer: 'done', source: 'report', implied: true });
    expect((await f.ledger.flowRun(run.id))!.state).toBe('ended');
    // One turn, so no follow-up was sent; the reply is still the step's output.
    expect(await f.ledger.runTurns((await f.ledger.runs(entry!.task))[0]!.id)).toEqual({
      turns: 1,
      followUps: 0,
    });
    expect((await f.ledger.flowOutputs(run.id, { name: 'out' }))[0]!.value).toContain(
      'I did the work and I am sure about it.',
    );
    // `flow show` marks it.
    expect(await ok(f.home, ['flow', 'show', run.id])).toContain('answered done (implied)');
    const json = JSON.parse(await ok(f.home, ['flow', 'show', run.id, '--json']));
    expect(json.entries[0].implied).toBe(true);
    // The mark is in the history, so a rebuild keeps it.
    await f.ledger.rebuild();
    expect((await f.ledger.flowEntries(run.id))[0]!.implied).toBe(true);
  }, 60_000);

  it('a written ANSWER is not implied', async () => {
    const f = await flowFleet();
    f.script(['All done.\nANSWER: done\nSUMMARY: s']);
    const { run } = await startFlow(f.ledger, `[[step]]\nid = "work"\nwho = "${L}"\n`);
    await drive(f, run.id);
    expect((await f.ledger.flowEntries(run.id))[0]).toMatchObject({
      answer: 'done',
      implied: false,
    });
  }, 60_000);

  it('a one-answer step whose ANSWER line names something else still gets the follow-up', async () => {
    const f = await flowFleet();
    f.script(['ANSWER: perhaps\nSUMMARY: s', 'ANSWER: done\nSUMMARY: s']);
    const { run } = await startFlow(f.ledger, `[[step]]\nid = "work"\nwho = "${L}"\n`);
    await drive(f, run.id);
    const [entry] = await f.ledger.flowEntries(run.id);
    expect(entry).toMatchObject({ answer: 'done', implied: false });
    expect(await f.ledger.runTurns((await f.ledger.runs(entry!.task))[0]!.id)).toMatchObject({
      turns: 2,
      followUps: 1,
    });
  }, 60_000);

  it('a step with two answers and no ANSWER line still gets the follow-up, then goes on', async () => {
    const f = await flowFleet();
    const source = `
[[step]]
id = "check"
who = "${L}"
gives = ["report"]
answers = ["pass", "fail"]
next = { pass = "after", fail = "end" }

[[step]]
id = "after"
who = "${L}"
`;
    f.script([
      'Looks fine to me.',
      'ANSWER: pass\nSUMMARY: it is fine\nOUTPUTS: none',
      'ANSWER: done',
    ]);
    const { run } = await startFlow(f.ledger, source);
    await drive(f, run.id);
    const entries = await f.ledger.flowEntries(run.id);
    expect(entries.map((one) => [one.step, one.answer, one.implied])).toEqual([
      ['check', 'pass', false],
      ['after', 'done', false],
    ]);
    const prompts = await promptsOf(f, entries[0]!);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.resumed).toBe(true);
    // The follow-up says what was wrong and asks for the whole block, outputs included (the step gives).
    expect(prompts[1]!.input).toContain('no ANSWER line I can read');
    expect(prompts[1]!.input).toContain('ANSWER: <pass|fail|blocked|needs-decision>');
    expect(prompts[1]!.input).toContain('OUTPUTS:');
    expect(await f.ledger.runTurns((await f.ledger.runs(entries[0]!.task))[0]!.id)).toMatchObject({
      turns: 2,
      followUps: 1,
    });
  }, 60_000);

  it('a second miss is an error of the step, and is not followed up again', async () => {
    const f = await flowFleet();
    const source = `
[[step]]
id = "check"
who = "${L}"
answers = ["pass", "fail"]
on_error = { retries = 0, then = "end" }
`;
    f.script(['I looked at it.', 'Still no block here.', 'unused']);
    const { run } = await startFlow(f.ledger, source);
    const outcomes = await drive(f, run.id);
    expect(outcomes[0]!.outcome?.reason).toBe('stuck');
    const [entry] = await f.ledger.flowEntries(run.id);
    expect(entry).toMatchObject({ answer: 'error', source: 'error' });
    expect(await f.ledger.runTurns((await f.ledger.runs(entry!.task))[0]!.id)).toMatchObject({
      turns: 2,
      followUps: 1,
    });
  }, 60_000);
});

describe('the raw reply a stuck step keeps (FR-18.43, FR-18.42)', () => {
  const STUCK = `
[[step]]
id = "check"
who = "${L}"
answers = ["pass", "fail"]
on_error = { retries = 0, then = "end" }
`;

  it('`flow output --raw <step>` prints it, `flow show` gives the error and its run', async () => {
    const f = await flowFleet();
    f.script(['First try, no block.', 'Second try, also no block at all.']);
    const { run } = await startFlow(f.ledger, STUCK);
    await drive(f, run.id);
    const raw = await ok(f.home, ['flow', 'output', run.id, '--raw', 'check']);
    expect(raw).toContain('Second try, also no block at all.');
    const json = JSON.parse(
      await ok(f.home, ['flow', 'output', run.id, '--raw', 'check', '--json']),
    );
    expect(json).toMatchObject({ step: 'check' });
    expect(json.raw).toContain('Second try');
    const shown = JSON.parse(await ok(f.home, ['flow', 'show', run.id, '--json']));
    const entry = shown.entries[0];
    expect(entry.answer).toBe('error');
    expect(entry.error.why).toBeTruthy();
    expect(entry.error.run).toBe((await f.ledger.runs(entry.task))[0]!.id);
    expect(await ok(f.home, ['flow', 'show', run.id])).toContain('error: ');
  }, 60_000);

  it('names the steps when the step is unknown, and says so when the step kept nothing', async () => {
    const f = await flowFleet();
    f.script(['ANSWER: pass\nSUMMARY: fine']);
    const { run } = await startFlow(f.ledger, STUCK);
    await drive(f, run.id);
    const unknown = await cli(f.home, ['flow', 'output', run.id, '--raw', 'nope', '--json']);
    expect(unknown.code).not.toBe(0);
    expect(JSON.parse(unknown.stdout).error.fix).toContain('check');
    const none = await cli(f.home, ['flow', 'output', run.id, '--raw', 'check', '--json']);
    expect(none.code).not.toBe(0);
    expect(JSON.parse(none.stdout).error.what).toContain('kept no raw reply');
    const both = await cli(f.home, ['flow', 'output', run.id, 'x', '--raw', 'check']);
    expect(both.code).not.toBe(0);
  }, 60_000);
});

describe('a question nobody can receive gets the follow-up first (FR-18.45, FR-18.26)', () => {
  const ASKING = `
[[step]]
id = "work"
who = "${L}"
on_error = { retries = 0, then = "end" }
`;

  it('an ASK to a person that does not exist gets one follow-up, and the step then answers', async () => {
    const f = await flowFleet();
    f.script([
      'I am not sure.\nANSWER: needs-decision\nSUMMARY: need input\nASK: person:nobody | Which database?',
      'ANSWER: done\nSUMMARY: I chose sqlite\nUNSURE: the database',
    ]);
    const { run } = await startFlow(f.ledger, ASKING);
    const outcomes = await drive(f, run.id);
    expect(outcomes[0]!.outcome?.reason).toBe('report');
    const [entry] = await f.ledger.flowEntries(run.id);
    expect(entry).toMatchObject({ answer: 'done', source: 'report' });
    const prompts = await promptsOf(f, entry!);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.input).toContain("couldn't be asked");
    expect(prompts[1]!.input).toContain('Choose yourself');
    expect(prompts[1]!.input).toContain('ask `you`');
    // No request reached anyone, and the step is not an error.
    expect(await f.ledger.requests({ state: 'open' })).toEqual([]);
    expect((await f.ledger.flowRun(run.id))!.state).toBe('ended');
  }, 60_000);

  it('asking again after the follow-up is an error of the step (on_error)', async () => {
    const f = await flowFleet();
    f.script([
      'ANSWER: needs-decision\nSUMMARY: s\nASK: person:nobody | Which?',
      'ANSWER: needs-decision\nSUMMARY: s\nASK: person:nobody | Please?',
    ]);
    const { run } = await startFlow(f.ledger, ASKING);
    await drive(f, run.id);
    const [entry] = await f.ledger.flowEntries(run.id);
    expect(entry).toMatchObject({ answer: 'error', source: 'error' });
    const runRow = (await f.ledger.runs(entry!.task))[0]!;
    expect(await f.ledger.runTurns(runRow.id)).toMatchObject({ turns: 2, followUps: 1 });
    // `flow show` gives the failed report's summary as the error (P27, brief A).
    const shown = JSON.parse(await ok(f.home, ['flow', 'show', run.id, '--json']));
    expect(shown.entries[0].error.why).toContain("couldn't be asked");
  }, 60_000);

  it('an ASK to `you` is a request, answered with `decide`, and the entry waits', async () => {
    const f = await flowFleet();
    f.script(['ANSWER: needs-decision\nSUMMARY: s\nASK: you | Ship it?']);
    const { run } = await startFlow(f.ledger, ASKING);
    await drive(f, run.id);
    const [entry] = await f.ledger.flowEntries(run.id);
    expect(entry!.answer).toBeNull();
    expect((await f.ledger.task(entry!.task))!.state).toBe('waiting-decision');
    const open = await f.ledger.requests({ state: 'open' });
    expect(open.map((one) => [one.addressee, one.question])).toEqual([['you', 'Ship it?']]);
    expect(await ok(f.home, ['flow', 'show', run.id])).toContain('waits for you to decide');
  }, 60_000);

  it('the brief says needs-decision is for a choice that is hard to undo (P27 point 3)', async () => {
    const f = await flowFleet();
    f.script(['ANSWER: done']);
    const { run } = await startFlow(f.ledger, ASKING);
    await drive(f, run.id);
    const [entry] = await f.ledger.flowEntries(run.id);
    const [first] = await promptsOf(f, entry!);
    expect(first!.input).toContain('needs-decision = only for a choice that is hard to undo');
    expect(first!.input).toContain('neither the task nor the code settles');
    expect(first!.input).toContain('Otherwise choose yourself and say what you chose in UNSURE');
  }, 60_000);
});

describe('resume on a loop (FR-18.47, P27 point 5)', () => {
  const LOOP = (resume: string): string => `
[[step]]
id = "build"
who = "${L}"
gets = ["input", "review"]
${resume}

[[step]]
id = "review"
who = "${L}"
gives = ["review"]
answers = ["pass", "fail"]
next = { pass = "end", fail = "build" }
`;
  const SCRIPT = [
    'built v1\nANSWER: done\nSUMMARY: b1',
    'Missing a null check in parse().\n\nANSWER: fail\nSUMMARY: r1',
    'built v2\nANSWER: done\nSUMMARY: b2',
    'Looks good now.\n\nANSWER: pass\nSUMMARY: r2',
  ];

  it('with `resume = true` the back edge to the same lane resumes the session; its first message has only the changed inputs', async () => {
    const f = await flowFleet();
    f.script(SCRIPT);
    const { run } = await startFlow(f.ledger, LOOP('resume = true'), { input: 'make the widget' });
    await drive(f, run.id);
    const entries = await f.ledger.flowEntries(run.id);
    expect(entries.map((one) => [one.step, one.answer])).toEqual([
      ['build', 'done'],
      ['review', 'fail'],
      ['build', 'done'],
      ['review', 'pass'],
    ]);
    expect((await f.ledger.flowRun(run.id))!.state).toBe('ended');

    const [first, , second] = entries;
    const firstPrompts = await promptsOf(f, first!);
    expect(firstPrompts[0]).toMatchObject({ resumed: false });
    expect(firstPrompts[0]!.input).toContain('make the widget');

    const runs1 = (await f.ledger.runs(first!.task)).filter((one) => one.session);
    const runs2 = (await f.ledger.runs(second!.task)).filter((one) => one.session);
    expect(runs2[0]!.session).toBe(runs1[0]!.session);
    const resumed = (await promptsOf(f, second!)).at(-1)!;
    expect(resumed.resumed).toBe(true);
    expect(resumed.input).toContain('The work came back to the step "build".');
    expect(resumed.input).toContain('## review\nMissing a null check in parse().');
    // `input` did not change, so it isn't sent again; neither is the whole brief.
    expect(resumed.input).not.toContain('make the widget');
    expect(resumed.input).not.toContain('End your reply with this block, last, once');
    expect(resumed.input).toContain('Answers: done, blocked, needs-decision.');
    expect(f.notices.filter((line) => line.includes('starts fresh'))).toEqual([]);
  }, 120_000);

  it('by default (resume false) a back edge starts a fresh session with the full brief', async () => {
    const f = await flowFleet();
    f.script(SCRIPT);
    const { run } = await startFlow(f.ledger, LOOP(''), { input: 'make the widget' });
    await drive(f, run.id);
    const entries = await f.ledger.flowEntries(run.id);
    expect(entries.map((one) => one.answer)).toEqual(['done', 'fail', 'done', 'pass']);
    const second = entries[2]!;
    const runs1 = (await f.ledger.runs(entries[0]!.task)).filter((one) => one.session);
    const runs2 = (await f.ledger.runs(second.task)).filter((one) => one.session);
    expect(runs2[0]!.session).not.toBe(runs1[0]!.session);
    const prompt = (await promptsOf(f, second)).at(-1)!;
    expect(prompt.resumed).toBe(false);
    expect(prompt.input).toContain('make the widget');
    expect(prompt.input).toContain('## review\nMissing a null check in parse().');
    expect(prompt.input).toContain('End your reply with this block, last, once');
  }, 120_000);
});

describe('the `changes` input (FR-18.48, P27 point 6)', () => {
  const CHANGES = `
[[step]]
id = "first"
who = "${L}"
gets = ["changes"]

[[step]]
id = "build"
who = "${L}"

[[step]]
id = "review"
who = "${L}"
gets = ["changes"]
`;

  it('is `no changes` before any work, then the diff since the folder as the flow run found it (P42)', async () => {
    const f = await flowFleet({ git: true });
    f.script([
      'nothing yet\nANSWER: done',
      { text: 'wrote it\nANSWER: done', touch: [['feature.txt', 'hello from build\n']] },
      'reviewed\nANSWER: done',
    ]);
    const changesBase = await changesBaseOf(f.git, f.repo!);
    const { run } = await startFlow(f.ledger, CHANGES, { project: 'shop', changesBase });
    const outcomes = await drive(f, run.id);
    expect(outcomes.map((one) => one.outcome?.reason ?? one.refused)).toEqual([
      'report',
      'report',
      'report',
    ]);
    const entries = await f.ledger.flowEntries(run.id);
    expect(entries.map((one) => one.answer)).toEqual(['done', 'done', 'done']);

    const first = (await promptsOf(f, entries[0]!))[0]!;
    expect(first.input).toContain('## changes\nno changes');

    const review = (await promptsOf(f, entries[2]!))[0]!;
    expect(review.input).toContain('## changes\ndiff --git a/feature.txt b/feature.txt');
    expect(review.input).toContain('+hello from build');
    // All three steps worked in the one folder of the project.
    expect((await promptsOf(f, entries[1]!))[0]!.cwd).toBe(review.cwd);
    expect(first.cwd).toBe(review.cwd);
  }, 120_000);

  it('is `no changes` when the run has no git worktree', async () => {
    const f = await flowFleet();
    f.script(['looked\nANSWER: done']);
    const { run } = await startFlow(
      f.ledger,
      `[[step]]\nid = "only"\nwho = "${L}"\ngets = ["changes"]\n`,
    );
    await drive(f, run.id);
    const [entry] = await f.ledger.flowEntries(run.id);
    expect((await promptsOf(f, entry!))[0]!.input).toContain('## changes\nno changes');
  }, 60_000);

  it('a diff over inline_max is given as a file, not inlined', async () => {
    const f = await flowFleet({ git: true });
    // Two files of about 20 kB (a file over the limit is left out of `changes`): together over the 32 kB default.
    const big = `${'x'.repeat(79)}\n`.repeat(250);
    f.script([
      {
        text: 'wrote a lot\nANSWER: done',
        touch: [
          ['big.txt', big],
          ['big2.txt', big],
        ],
      },
      'reviewed\nANSWER: done',
    ]);
    const source = `
[[step]]
id = "build"
who = "${L}"

[[step]]
id = "review"
who = "${L}"
gets = ["changes"]
`;
    const changesBase = await changesBaseOf(f.git, f.repo!);
    const { run } = await startFlow(f.ledger, source, { project: 'shop', changesBase });
    await drive(f, run.id);
    const entries = await f.ledger.flowEntries(run.id);
    const review = (await promptsOf(f, entries[1]!))[0]!;
    expect(review.input).toContain('Read these files first:');
    expect(review.input).toMatch(/- changes: .*changes\.txt/);
    expect(review.input).not.toContain('## changes');
    expect(review.input).not.toContain('x'.repeat(79));
  }, 120_000);
});
