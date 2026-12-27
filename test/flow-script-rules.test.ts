// Flows written as scripts, the pure part (FR-18.52–FR-18.61): one replay of a script, the shapes of
// answers, how a reply is read, the lines at a script's top, the parts of a project and what a lead
// decided. No ledger and no model; the runs are in flow-script-runs.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFlow, summary } from '../src/flows/check.js';
import { parseFlow } from '../src/flows/parse.js';
import { labelOf, stepName, valueOf, type FinishedCall } from '../src/flows/script/calls.js';
import { checkScript, formOf, headerOf } from '../src/flows/script/header.js';
import { readDecision } from '../src/flows/script/lead.js';
import { partLine, partsFor, partsSection } from '../src/flows/script/parts.js';
import { readReply } from '../src/flows/script/reply.js';
import { fitShape, readShape, shapeProblem, shapeText } from '../src/flows/script/shape.js';
import { replay, type ReplayInput, type ReplayOutput } from '../src/flows/script/worker.js';
import { tempDir } from './helpers.js';

interface Asked {
  id: string;
  kind: string;
  label: string;
  text: string;
  turn?: number;
}
type Finished = ReplayInput['finished'];

const run = (source: string, finished: Finished = [], more: Partial<ReplayInput> = {}) =>
  replay({ file: 'x.js', input: 'go', before: [], parts: [], source, finished, ...more });
const asked = (out: ReplayOutput): Asked[] => out.calls as unknown as Asked[];
const done = (call: Asked, value: unknown): Finished[number] => ({
  id: call.id,
  step: call.label,
  value,
});

/** Runs a script to its end, answering one open call at a time in an order `seed` picks. */
async function drive(source: string, answer: (call: Asked) => unknown, seed = 1) {
  let state = seed;
  const pick = (most: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % most;
  };
  const finished: Finished = [];
  let out = await run(source, finished);
  while (out.state === 'waiting') {
    if (finished.length > 200) throw new Error('the script never ends');
    const open = asked(out);
    const call = open[pick(open.length)]!;
    finished.push(done(call, answer(call)));
    out = await run(source, finished);
  }
  return { out, finished };
}

describe('one replay of a script', () => {
  it('asks for all that can be at work at once, and goes on from what is finished', async () => {
    const source = `const [a, b] = await all(['a', 'b'].map((x) => agent('do ' + x, { who: 'm/x' })));
      return agent('join ' + a + b, { who: 'm/x' });`;
    const first = await run(source);
    expect(first.state).toBe('waiting');
    expect(asked(first).map((one) => one.text)).toEqual(['do a', 'do b']);
    const [a, b] = asked(first) as [Asked, Asked];
    // One is still at work: nothing new is asked for, and the finished one isn't asked again.
    const half = await run(source, [done(b, 'B')]);
    expect(asked(half).map((one) => one.id)).toEqual([a.id]);
    const both = await run(source, [done(b, 'B'), done(a, 'A')]);
    expect(asked(both).map((one) => one.text)).toEqual(['join AB']);
    const end = await run(source, [done(b, 'B'), done(a, 'A'), done(asked(both)[0]!, 'AB!')]);
    expect(end).toMatchObject({ state: 'done', value: 'AB!', calls: [] });
  });

  it('comes to the same result in whichever order the calls end, equal calls told apart', async () => {
    const source = `const seen = [];
      for (;;) {
        const found = (await all(['a', 'b', 'c'].map((x) => agent('find ' + x + ' ' + seen.length, { who: 'm/x', gives: ['text'] })))).flat().filter((x) => !seen.includes(x));
        if (found.length === 0) break;
        seen.push(...found);
        await all(found.map(async (x) => { await agent('fix ' + x, { who: 'm/x' }); const t = await cmd('npm test'); return agent('judge ' + x + t.text, { who: 'm/x' }); }));
      }
      return seen.sort();`;
    for (let seed = 1; seed <= 25; seed++) {
      let test = 0;
      const { out, finished } = await drive(
        source,
        (call) => {
          if (call.kind === 'cmd') return { ok: true, exit: 0, text: `t${test++}` };
          if (!call.text.startsWith('find')) return 'ok';
          return call.text.endsWith(' 0') ? [`${call.text[5]}1`, `${call.text[5]}2`] : [];
        },
        seed,
      );
      expect(out.why).toBeUndefined();
      expect(out.value).toEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2']);
      // Three finders twice, and a fix, a test and a judge for each of the six: none asked twice.
      expect(finished).toHaveLength(24);
    }
  });

  it('keeps a call the same when its options are written in another order, or under another heading', async () => {
    const one = await run(`return agent('a', { who: 'm/x', tools: 'read' });`);
    const two = await run(`group('later'); return agent('a', { tools: 'read', who: 'm/x' });`);
    const other = await run(`return agent('a', { who: 'm/x', tools: 'edit' });`);
    expect(asked(two)[0]!.id).toBe(asked(one)[0]!.id);
    expect(asked(other)[0]!.id).not.toBe(asked(one)[0]!.id);
  });

  it('gives a conversation one turn at a time', async () => {
    const source = `const a = open('m/x', { label: 'ann' }), b = open('m/x', { label: 'bob' });
      const [x, y] = await all([a.say('1'), b.say('1')]);
      a.say('2');
      return [x, y, await a.say('3')];`;
    const { out } = await drive(source, (call) => `${call.label}${call.turn}`, 3);
    expect(out.value).toEqual(['ann1', 'bob1', 'ann3']);
  });

  it('makes the later turns of a conversation other calls when an earlier one was changed', async () => {
    const talk = (text: string): string =>
      `const a = open('m/x'); await a.say('${text}'); return a.say('same');`;
    const one = asked(await run(talk('1')))[0]!;
    const two = asked(await run(talk('1'), [done(one, 'x')]))[0]!;
    const old = [done(one, 'x'), done(two, 'y')];
    const changed = asked(await run(talk('other'), old))[0]!;
    expect(changed.id).not.toBe(one.id);
    const after = await run(talk('other'), [...old, done(changed, 'z')]);
    expect(after.state).toBe('waiting');
    expect(asked(after)[0]!.id).not.toBe(two.id);
  });

  it('`first` takes the first that gives something and drops the others', async () => {
    const source = `return first([agent('p', { who: 'm/x' }), agent('q', { who: 'm/x' })]);`;
    const [p, q] = asked(await run(source)) as [Asked, Asked];
    // One that failed gives null: the other may still give something.
    expect((await run(source, [done(p, null)])).state).toBe('waiting');
    expect(await run(source, [done(q, 'Q')])).toMatchObject({
      state: 'done',
      value: 'Q',
      dropped: [p.id],
    });
    expect((await run(source, [done(p, null), done(q, null)])).value).toBeNull();
  });

  it('names what a changed script no longer asks for', async () => {
    const [a, b] = asked(
      await run(`return all([agent('a', { who: 'm/x' }), agent('b', { who: 'm/x' })]);`),
    ) as [Asked, Asked];
    const out = await run(
      `const a = await agent('a', { who: 'm/x' }); return agent('c' + a, { who: 'm/x' });`,
      [done(a, 'A'), done(b, 'B')],
    );
    expect(asked(out).map((one) => one.text)).toEqual(['cA']);
    expect(out.unused).toEqual([b.id]);
  });

  it('gives the script its input, the parts and what was done before', async () => {
    const out = await run(`return [input, parts[0].name, before[0].value];`, [], {
      parts: [{ name: 'check' }],
      before: [{ step: 'a', asked: 'x', value: 'was' }],
    });
    expect(out.value).toEqual(['go', 'check', 'was']);
  });

  it.each([
    ['a call nobody waits for', "agent('x', { who: 'm/x' }); return 1", /nobody waits/],
    ['a wait for nothing', 'await new Promise(() => {})', /never comes/],
    ['the clock', 'return Date.now()', /no clock/],
    ['a date of now', 'return new Date()', /no clock/],
    ['random numbers', 'return Math.random()', /random/],
    ['its own line', 'const a = 1;\nreturn a.b.c', /line 2/],
    ['no who', "await agent('x')", /needs who/],
    ['an unknown option', "await agent('x', { who: 'm/x', tool: 'read' })", /no option "tool"/],
    ['a wrong tools level', "await agent('x', { who: 'm/x', tools: 'raed' })", /one of none, read/],
    ['a wrong effort', "await agent('x', { who: 'm/x', effort: 'maximum' })", /one of low/],
    ['a text for yes or no', "await agent('x', { who: 'm/x', copy: 'true' })", /true or false/],
    ['a shape that is none', "await agent('x', { who: 'm/x', gives: 'string' })", /a shape is/],
    ['an empty `in`', "await cmd('x', { in: null })", /in` is empty/],
    ['an `in` left undefined', "await cmd('x', { in: undefined })", /in` is empty/],
    ['`after` with no `then`', "await ask('x', { after: '5m' })", /together/],
    [
      'a `then` that is no answer',
      "await ask('x', { answers: ['a'], after: '5m', then: 'b' })",
      /one of its answers/,
    ],
    [
      'an error nobody caught',
      "(async () => { throw new Error('lost') })(); await agent('x', { who: 'm/x' })",
      /lost/,
    ],
    ['code made from text', "return eval('1')", /./],
  ])('fails with why: %s', async (_name, source, why) => {
    const out = await run(source);
    expect(out.state).toBe('failed');
    expect(out.why).toMatch(why);
  });

  it('has no files, network, timers or process', async () => {
    const out = await run(
      'return [typeof process, typeof require, typeof fetch, typeof setTimeout]',
    );
    expect(new Set(out.value as string[])).toEqual(new Set(['undefined']));
  });
});

describe('the shape of an answer', () => {
  it('is read from a reply with words around it, plain forms forgiven', () => {
    const shape = { ok: 'yes/no', n: 'number', list: ['text'], 'why?': 'text' };
    const text = 'Sure!\n```json\n{"ok":"yes","n":"3","list":["a"]}\n```\n';
    expect(readShape(text, shape)).toEqual({ value: { ok: true, n: 3, list: ['a'] } });
    expect(readShape('It is {"x":{"p":["q"]}} ok', { '*': { '*': ['text'] } })).toEqual({
      value: { x: { p: ['q'] } },
    });
    expect(readShape('**Fine.**', 'fine|bad')).toEqual({ value: 'fine' });
  });

  it('says what is wrong with an answer', () => {
    expect(readShape('{"a":1}', { b: 'text' })).toEqual({ problem: 'the answer.b is missing' });
    expect(readShape('no idea', { b: 'text' })).toEqual({
      problem: 'the reply holds no JSON I can read',
    });
    expect(fitShape(['a', {}], ['text'])).toEqual({ problem: "the answer[1] isn't a text" });
    expect(fitShape('c', 'a|b')).toEqual({ problem: "the answer isn't one of a, b" });
  });

  it('is told to the agent, and a wrong shape is named', () => {
    expect(shapeText({ names: ['text'], go: 'yes/no', 'why?': 'text' })).toBe(
      '{"names": ["<text>", ...], "go": <true or false>, "why": "<text>" or left out}',
    );
    expect(shapeProblem({ a: ['text', 'text'] })).toMatch(/gives\.a is a list/);
    expect(shapeProblem({})).toMatch(/empty object/);
    expect(shapeProblem('a|b')).toBeUndefined();
  });
});

describe("an agent's reply to a script", () => {
  const call = { id: 'x:1', kind: 'agent', label: 'a', text: 'do it' } as const;

  it('is its answer, whole', () => {
    expect(readReply('It works.\n\nTwo files.', call)).toMatchObject({
      answer: 'done',
      outputs: [{ name: 'answer', value: 'It works.\n\nTwo files.' }],
    });
  });

  it('may end in blocked, a question, or a doubt', () => {
    expect(readReply('No key here.\nANSWER: blocked', call).answer).toBe('blocked');
    expect(readReply('ANSWER: needs-decision\nASK: you | delete it?', call)).toMatchObject({
      answer: 'needs-decision',
      ask: { to: 'you', question: 'delete it?' },
    });
    expect(readReply('Done.\nDOUBT: the plan misses the tests', call)).toMatchObject({
      answer: 'done',
      outputs: [
        { name: 'answer', value: 'Done.' },
        { name: 'doubt', value: 'the plan misses the tests' },
      ],
    });
    expect(readReply('Done.\nDOUBT: none', call).outputs).toHaveLength(1);
  });

  it("can't be used when empty or of another shape", () => {
    expect(readReply('  ', call).problem).toBe('it is empty');
    expect(readReply('hello', { ...call, gives: { n: 'number' } }).problem).toMatch(/no JSON/);
    expect(readReply('{"n": 2}', { ...call, gives: { n: 'number' } }).outputs[0]!.value).toBe(
      '{"n":2}',
    );
  });
});

describe('what a finished call gives its script', () => {
  const base: FinishedCall = {
    call: { id: 'x:1', kind: 'agent', label: 'a', text: 'x' },
    step: 'a',
    answer: 'done',
    source: 'report',
    raw: '',
    outputs: [{ name: 'answer', kind: 'text', value: 'hi' }],
  };
  const of = (more: Partial<FinishedCall>, call: Partial<FinishedCall['call']> = {}): unknown =>
    valueOf({ ...base, ...more, call: { ...base.call, ...call } });

  it('is the answer, or null for one that failed', () => {
    expect(of({})).toBe('hi');
    expect(of({ answer: 'error', source: 'error' })).toBeNull();
    expect(of({ answer: 'blocked' })).toBeNull();
  });

  it('is the exit code and the text for a command', () => {
    const printed = [{ name: 'printed', kind: 'text' as const, value: 'two failed' }];
    expect(
      of({ answer: 'fail', source: 'exit', raw: 'exit 3\n…', outputs: printed }, { kind: 'cmd' }),
    ).toEqual({ ok: false, exit: 3, text: 'two failed' });
  });

  it('is your answer and note, or the one taken by itself', () => {
    const outputs = [
      { name: 'answer', kind: 'text' as const, value: 'yes' },
      { name: 'note', kind: 'text' as const, value: 'soon' },
    ];
    expect(of({ outputs }, { kind: 'ask' })).toEqual({ answer: 'yes', note: 'soon' });
    expect(of({ answer: 'no', source: 'timeout', outputs: [] }, { kind: 'ask' })).toEqual({
      answer: 'no',
      note: null,
      byItself: true,
    });
  });

  it('names the copy an agent worked in, none when it changed nothing', () => {
    const copy = (value: string) => [
      ...base.outputs,
      { name: 'copy', kind: 'text' as const, value },
    ];
    expect(of({ outputs: copy('a') }, { copy: true })).toEqual({ answer: 'hi', copy: 'a' });
    expect(of({ outputs: copy('') }, { copy: true })).toEqual({ answer: 'hi', copy: null });
  });
});

describe('a script as a file', () => {
  it('is told apart from a file of steps', () => {
    expect(formOf('# a\nname = "x"\n\n[[step]]\nwho = "ana"')).toBe('steps');
    expect(formOf('// for: x\nconst a = 1;')).toBe('script');
    expect(formOf('input.length; x == 3')).toBe('script');
  });

  it('says about itself in the lines at its top', () => {
    const { header, findings } = headerOf(
      '// for: finds faults\n// starts: 0 7 * * 1-5 in shop\n// may change: no\n// important\n// at once: 2\ncode\n// lead: ana',
    );
    expect(findings).toEqual([]);
    expect(header).toEqual({
      for: 'finds faults',
      starts: { schedule: '0 7 * * 1-5', project: 'shop' },
      mayChange: false,
      important: true,
      atOnce: 2,
    });
  });

  it('is checked without running it: each mistake with its line and what to do', () => {
    const source = "// at once: many\n// starts: tomorrow\nimport x from 'y';\nreturn agent('')";
    const findings = checkScript(source, 'a.js');
    expect(findings.map((one) => [one.level, one.line])).toEqual([
      ['error', 1],
      ['error', 2],
      ['error', 3],
    ]);
    expect(findings[2]!.fix).toMatch(/take the import line out/);
    expect(checkScript('return 1', 'a.js')).toMatchObject([
      { level: 'warning', what: 'the script starts nothing' },
    ]);
  });

  it('names its steps by their labels, each its own', () => {
    expect(labelOf('Read the docs!')).toBe('Read-the-docs');
    expect(labelOf('…')).toBe('step');
    expect(stepName('build', new Set(['build', 'build-2']))).toBe('build-3');
    expect(stepName('end', new Set())).toBe('end-2');
  });
});

describe('the parts of a project', () => {
  function home(): string {
    const dir = tempDir();
    mkdirSync(path.join(dir, 'flows'));
    const write = (name: string, text: string): void =>
      writeFileSync(path.join(dir, 'flows', name), text);
    write(
      'app.toml',
      'projects = ["shop"]\n\n[[step]]\nid = "click"\ncmd = "npx playwright test"\nfor = "clicks through the screens"\nfits = "a screen could have changed"\nimportant = true\n\n[[step]]\nid = "plain"\nwho = "ana"\n',
    );
    write('review.js', "// for: two reviewers\nreturn agent(input, { who: 'ana' });");
    write('old.toml', '[[step]]\nwho = "ana"\n');
    return dir;
  }

  it('are the flows and steps that say what they are for, by project', () => {
    const dir = home();
    expect(partsFor(dir, 'shop')).toEqual([
      {
        name: 'app/click',
        for: 'clicks through the screens',
        fits: 'a screen could have changed',
        important: true,
        gets: [],
      },
      { name: 'review', for: 'two reviewers', fits: '', important: false, gets: ['input'] },
    ]);
    expect(partsFor(dir, 'other').map((one) => one.name)).toEqual(['review']);
    expect(partsFor(tempDir(), null)).toEqual([]);
  });

  it('are told to an agent, whose judgement it is; an important one left out needs a reason', () => {
    const parts = partsFor(home(), 'shop');
    expect(partLine(parts[0]!)).toBe(
      '- app/click (important): clicks through the screens. Belongs: a screen could have changed.',
    );
    const told = partsSection(parts, true).join('\n');
    expect(told).toContain('yours to judge');
    expect(told).toContain('left out <name>');
    expect(partsSection([parts[1]!], true).join('\n')).not.toContain('left out');
    expect(partsSection([], true)).toEqual([]);
  });
});

describe("a lead's decision", () => {
  it('is read from the lines at its end', () => {
    expect(readDecision('Fine.\nDECISION: go on\nWHY: it works')).toEqual({
      what: 'go on',
      why: 'it works',
      open: 'finish',
    });
    expect(
      readDecision('```js\nreturn 1;\n```\n**DECISION:** new script\nWHY: shorter\nAT WORK: stop'),
    ).toEqual({ what: 'new script', why: 'shorter', script: 'return 1;', open: 'stop' });
  });

  it('is no decision without the line, or without the script it promises', () => {
    expect(readDecision('I think so')).toHaveProperty('problem');
    expect(readDecision('DECISION: new script\nWHY: x')).toHaveProperty('problem');
  });
});

describe('a step whose command has several lines', () => {
  it('is named once by the check, since each line has to work now', () => {
    const source =
      '[[step]]\nid = "a"\ncmd = "npm run lint\\nnpm test"\n\n[[step]]\nid = "b"\ncmd = "npm test"\n';
    const findings = checkFlow(parseFlow(source, 'f.toml'), {
      persons: [],
      processes: [],
      lanes: [],
    } as unknown as Parameters<typeof checkFlow>[1]);
    const said = findings.filter((one) => JSON.stringify(one).includes('each line has to work'));
    expect(said).toHaveLength(1);
    expect(JSON.stringify(said[0])).toContain('`a`');
    expect(JSON.stringify(said[0])).not.toContain('`b`');
  });
});

describe('a file of steps with keys from before scripts', () => {
  it('still has no errors, so a saved flow keeps running', () => {
    const source =
      '[[step]]\nid = "a"\nwho = "ana"\nfanout = { n = 2 }\non_worker_error = { then = "lost" }\nnext = ["b", "c"]\n\n[[step]]\nid = "b"\nwho = "ana"\n\n[[step]]\nid = "c"\nwho = "ana"\njoin = "all"\n';
    const findings = checkFlow(parseFlow(source, 'f.toml'), {
      persons: ['ana'],
      processes: [],
      lanes: [],
    } as unknown as Parameters<typeof checkFlow>[1]);
    expect(summary(findings).errors, JSON.stringify(findings)).toBe(0);
    for (const key of ['fanout', 'on_worker_error', 'next', 'join']) {
      expect(findings.some((one) => one.key === key && one.level === 'warning')).toBe(true);
    }
  });
});
