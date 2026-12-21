// P26 points 4 and 6a (and P27 point 4): reading a step's answer block, a step's brief and the
// follow-up (FR-18.15–FR-18.19, FR-18.44, FR-18.45). `src/flows/answer.ts` and `brief.ts` are pure.
import { describe, expect, it } from 'vitest';
import { readAnswer } from '../src/flows/answer.js';
import { entryBrief, followUpPrompt, inlineFlags } from '../src/flows/brief.js';
import type { FlowSnapshot, SnapStep } from '../src/flows/engine.js';
import { snapshotOf } from '../src/flows/version.js';

/** The first step of a one-step flow file with `extra` lines under `who`. */
function stepOf(extra = ''): SnapStep {
  const flow = snapshotOf(`[[step]]\nid = "s"\nwho = "x/y"\n${extra}\n`, 't');
  return flow.steps[0]!;
}

const PASS_FAIL = 'answers = ["pass", "fail"]';

describe('readAnswer: tolerant of form (FR-18.16)', () => {
  const step = stepOf(PASS_FAIL);

  it.each([
    ['ANSWER: pass'],
    ['answer: PASS'],
    ['ANSWER:pass'],
    ['ANSWER:    pass   '],
    ['**ANSWER:** pass'],
    ['**ANSWER**: pass'],
    ['- ANSWER: pass'],
    ['## ANSWER: pass'],
    ['> ANSWER: pass'],
    ['ANSWER: "pass"'],
    ["ANSWER: 'pass'"],
    ['ANSWER: `pass`'],
    ['**Answer:** "Pass"'],
    ['ANSWER: <pass>'],
    ['ANSWER: pass.'],
    ['ANSWER: *pass*'],
    ['ANSWER: Pass\r'],
  ])('reads %j as pass', (line) => {
    expect(readAnswer(`Some text.\n\n${line}\nSUMMARY: ok`, step).answer).toBe('pass');
  });

  it('reads a block inside a code fence, and the text above it', () => {
    const read = readAnswer(
      [
        'I checked it.',
        '',
        '```',
        'ANSWER: fail',
        'SUMMARY: two tests broke',
        'UNSURE: none',
        '```',
      ].join('\n'),
      step,
    );
    expect(read.answer).toBe('fail');
    expect(read.summary).toBe('two tests broke');
    expect(read.unsure).toBeUndefined();
    expect(read.written).toBe(true);
  });

  it('reads a block under a rule line', () => {
    expect(readAnswer('done.\n---\nANSWER: pass\nSUMMARY: s', step).answer).toBe('pass');
  });

  it('takes the last ANSWER when the reply has two blocks', () => {
    const text =
      'ANSWER: fail\nSUMMARY: first thoughts\n\nlater...\n\nANSWER: pass\nSUMMARY: final';
    const read = readAnswer(text, step);
    expect(read.answer).toBe('pass');
    expect(read.summary).toBe('final');
  });

  it('allows the reserved answers whatever the step lists', () => {
    expect(readAnswer('ANSWER: blocked\nSUMMARY: no repo', step).answer).toBe('blocked');
    expect(readAnswer('ANSWER: needs-decision', step).answer).toBe('needs-decision');
    expect(readAnswer('ANSWER: Needs Decision', step).answer).toBe('needs-decision');
    expect(readAnswer('ANSWER: needs_decision', step).answer).toBe('needs-decision');
  });

  it('keeps the step answer`s own spelling', () => {
    const mixed = stepOf('answers = ["Go", "Stop"]');
    expect(readAnswer('ANSWER: go', mixed).answer).toBe('Go');
  });
});

describe('readAnswer: strict on meaning (FR-18.16)', () => {
  const step = stepOf(PASS_FAIL);

  it('an answer that is not in the step`s list is not an answer', () => {
    const read = readAnswer('ANSWER: maybe\nSUMMARY: s', step);
    expect(read.answer).toBeUndefined();
    expect(read.ambiguous).toBeUndefined();
    expect(read.written).toBe(true);
  });

  it.each([['pass | fail'], ['pass or fail'], ['pass, fail'], ['pass/fail'], ['fail; pass']])(
    'never guesses between two: %j is ambiguous',
    (value) => {
      const read = readAnswer(`ANSWER: ${value}\nSUMMARY: s`, step);
      expect(read.answer).toBeUndefined();
      expect([...(read.ambiguous ?? [])].sort()).toEqual(['fail', 'pass']);
    },
  );

  it('the template line of the brief (every answer, piped) is ambiguous', () => {
    const read = readAnswer('ANSWER: <pass|fail|blocked|needs-decision>', step);
    expect(read.answer).toBeUndefined();
    expect(read.ambiguous).toHaveLength(4);
  });

  it('a list that repeats one answer is that answer', () => {
    expect(readAnswer('ANSWER: pass, pass', step).answer).toBe('pass');
  });

  it.each([['pass, mostly'], ['I think pass'], ['pass because the tests pass'], ['not fail']])(
    'words around an answer name none: %j',
    (value) => {
      const read = readAnswer(`ANSWER: ${value}\nSUMMARY: s`, step);
      expect(read.answer).toBeUndefined();
      expect(read.ambiguous).toBeUndefined();
    },
  );

  it('no ANSWER line is none, and not `written`', () => {
    const read = readAnswer('I did the work, all fine.', step);
    expect(read.answer).toBeUndefined();
    expect(read.written).toBe(false);
  });

  it('a sentence under the block is no part of the answer', () => {
    const read = readAnswer('ANSWER: pass\n\nHope that helps: fail is unlikely.', step);
    expect(read.answer).toBe('pass');
  });

  it('an empty reply reads as nothing', () => {
    expect(readAnswer('', step)).toMatchObject({ outputs: [], written: false });
  });
});

describe('readAnswer: the other fields (FR-18.16, FR-18.26)', () => {
  const step = stepOf(PASS_FAIL);

  it('reads SUMMARY over several lines, UNSURE, and drops `none`', () => {
    const read = readAnswer(
      'ANSWER: pass\nSUMMARY: line one\nline two\nUNSURE: the retry count\n',
      step,
    );
    expect(read.summary).toBe('line one\nline two');
    expect(read.unsure).toBe('the retry count');
    expect(readAnswer('ANSWER: pass\nUNSURE: none', step).unsure).toBeUndefined();
    expect(readAnswer('ANSWER: pass\nUNSURE: N/A', step).unsure).toBeUndefined();
  });

  it('reads ASK as who and the question, and needs both', () => {
    expect(
      readAnswer('ANSWER: needs-decision\nASK: person:ana | Which database?', step).ask,
    ).toEqual({ to: 'person:ana', question: 'Which database?' });
    expect(readAnswer('ANSWER: needs-decision\nASK: you | Ship it?', step).ask).toEqual({
      to: 'you',
      question: 'Ship it?',
    });
    expect(readAnswer('ANSWER: needs-decision\nASK: you', step).ask).toBeUndefined();
    expect(readAnswer('ANSWER: needs-decision\nASK: | Why?', step).ask).toBeUndefined();
  });
});

describe('outputs: sections, text above the block, files (FR-18.17)', () => {
  it('the text above the block is the one output of a step that gives one name', () => {
    const step = stepOf('gives = ["plan"]');
    const read = readAnswer('Step 1: do a.\nStep 2: do b.\n\nANSWER: done\nSUMMARY: s', step);
    expect(read.outputs).toEqual([
      { name: 'plan', kind: 'text', value: 'Step 1: do a.\nStep 2: do b.' },
    ]);
  });

  it('`## name` sections matching `gives` become those outputs; other headings are content', () => {
    const step = stepOf('gives = ["plan", "risks"]');
    const text = [
      '## plan',
      'Do a then b.',
      '### detail',
      'More about a.',
      '',
      '## notes',
      'Not asked for, so part of the risks section.',
      '',
      '## risks',
      'It might fail.',
      '',
      'ANSWER: done',
      'SUMMARY: s',
    ].join('\n');
    const read = readAnswer(text, step);
    expect(read.outputs.map((one) => one.name)).toEqual(['plan', 'risks']);
    expect(read.outputs[0]!.value).toBe(
      'Do a then b.\n### detail\nMore about a.\n\n## notes\nNot asked for, so part of the risks section.',
    );
    expect(read.outputs[1]!.value).toBe('It might fail.');
  });

  it('with sections for a flow of two gives and none matching, no output', () => {
    const step = stepOf('gives = ["plan", "risks"]');
    expect(readAnswer('just text\nANSWER: done', step).outputs).toEqual([]);
  });

  it('a section that is empty is left out', () => {
    const step = stepOf('gives = ["plan", "risks"]');
    const read = readAnswer('## plan\n\n## risks\nR\nANSWER: done', step);
    expect(read.outputs.map((one) => one.name)).toEqual(['risks']);
  });

  it('a step that gives nothing has no outputs', () => {
    expect(readAnswer('some text\nANSWER: done', stepOf()).outputs).toEqual([]);
  });

  it('OUTPUTS: name=path names files, and replaces a text output of the same name', () => {
    const step = stepOf('gives = ["plan"]');
    const read = readAnswer('A text plan.\n\nANSWER: done\nOUTPUTS: plan=out/plan.md', step);
    expect(read.outputs).toEqual([{ name: 'plan', kind: 'file', value: 'out/plan.md' }]);
  });

  it('OUTPUTS reads several entries (lines, `;` or `, `), and none or `-` is nothing', () => {
    const step = stepOf('gives = ["a", "b", "c"]');
    const read = readAnswer('ANSWER: done\nOUTPUTS: a=one.txt; b=two.txt, c=three.txt', step);
    expect(read.outputs.map((one) => [one.name, one.value])).toEqual([
      ['a', 'one.txt'],
      ['b', 'two.txt'],
      ['c', 'three.txt'],
    ]);
    expect(readAnswer('ANSWER: done\nOUTPUTS: none', step).outputs).toEqual([]);
    expect(readAnswer('ANSWER: done\nOUTPUTS: -', step).outputs).toEqual([]);
    expect(readAnswer('ANSWER: done\nOUTPUTS: nonsense without equals', step).outputs).toEqual([]);
  });
});

describe('entryBrief (FR-18.15)', () => {
  const flow = { name: 'f', hash: 'h', steps: [], loopMax: 3, maxEntries: 100 } as FlowSnapshot;
  const text = (name: string, value: string) => ({
    name,
    kind: 'text' as const,
    value,
    bytes: Buffer.byteLength(value, 'utf8'),
  });

  it('is the step`s does, then its inputs, then only the answer lines that apply', () => {
    const step = stepOf(`does = "Review the change."\n${PASS_FAIL}`);
    const brief = entryBrief({ flow, step, inputs: [text('plan', 'Do a.')], inlineMax: 1000 });
    expect(brief.raisedToRead).toBe(false);
    expect(brief.files).toEqual([]);
    const at = (needle: string): number => brief.text.indexOf(needle);
    expect(at('Review the change.')).toBe(0);
    expect(at('## plan\nDo a.')).toBeGreaterThan(0);
    expect(at('ANSWER: <pass|fail|blocked|needs-decision>')).toBeGreaterThan(at('## plan'));
    expect(brief.text).toContain('SUMMARY:');
    expect(brief.text).toContain('UNSURE:');
    expect(brief.text).toContain('ASK:');
  });

  it('has no OUTPUTS line when the step gives nothing, and one when it does', () => {
    const none = entryBrief({ flow, step: stepOf(), inputs: [], inlineMax: 1000 });
    expect(none.text).not.toContain('OUTPUTS:');
    const gives = entryBrief({
      flow,
      step: stepOf('gives = ["plan"]'),
      inputs: [],
      inlineMax: 1000,
    });
    expect(gives.text).toContain('OUTPUTS:');
    expect(gives.text).toContain('above the block is the "plan" output');
    const several = entryBrief({
      flow,
      step: stepOf('gives = ["plan", "risks"]'),
      inputs: [],
      inlineMax: 1000,
    });
    expect(several.text).toContain('"## <name>"');
    expect(several.text).toContain('plan, risks');
  });

  it('says what needs-decision is for (P27 point 3)', () => {
    const { text: brief } = entryBrief({ flow, step: stepOf(), inputs: [], inlineMax: 1000 });
    expect(brief).toContain('hard to undo');
    expect(brief).toContain('neither the task nor the code settles');
    expect(brief).toContain('choose yourself');
    expect(brief).toContain('UNSURE');
  });

  it('without `does` names the step and the flow', () => {
    const brief = entryBrief({ flow, step: stepOf(), inputs: [], inlineMax: 1000 });
    expect(brief.text).toContain('Do the step "s" of the flow "f".');
  });

  it('inlines inputs up to inline_max and lists the rest as files, raised to read', () => {
    const small = text('small', 'x'.repeat(40));
    // The caller stages a text input over the limit to a file and passes its path as the value.
    const big = { name: 'big', kind: 'text' as const, value: '/tmp/big.txt', bytes: 100 };
    const file = { name: 'doc', kind: 'file' as const, value: '/tmp/doc.md', bytes: 5 };
    const brief = entryBrief({ flow, step: stepOf(), inputs: [small, big, file], inlineMax: 60 });
    expect(brief.text).toContain(`## small\n${small.value}`);
    expect(brief.text).not.toContain('## big');
    expect(brief.text).toContain('Read these files first:');
    expect(brief.text).toContain('- big: ' + big.value);
    expect(brief.text).toContain('- doc: /tmp/doc.md');
    expect(brief.files).toEqual([big.value, '/tmp/doc.md']);
    expect(brief.raisedToRead).toBe(true);
  });

  it('inlineFlags counts a running total: one over the limit is not inlined, a later small one may', () => {
    expect(
      inlineFlags(
        [
          { kind: 'text', bytes: 30 },
          { kind: 'text', bytes: 50 },
          { kind: 'text', bytes: 20 },
          { kind: 'file', bytes: 1 },
        ],
        60,
      ),
    ).toEqual([true, false, true, false]);
  });
});

describe('followUpPrompt (FR-18.19, FR-18.45)', () => {
  const step = stepOf(`${PASS_FAIL}\ngives = ["plan"]`);

  it('for a missing answer says so and lists the answers and the whole block', () => {
    const prompt = followUpPrompt(step, 'missing');
    expect(prompt).toContain('no ANSWER line I can read');
    expect(prompt).toContain('Reply again with the whole block.');
    expect(prompt).toContain('ANSWER: <pass|fail|blocked|needs-decision>');
    expect(prompt).toContain('OUTPUTS:'); // the step gives
    expect(prompt).toContain('UNSURE:');
    expect(prompt).toContain('ASK:');
  });

  it('for an ambiguous one names the answers it found', () => {
    const prompt = followUpPrompt(step, 'ambiguous', ['pass', 'fail']);
    expect(prompt).toContain('names more than one answer (pass, fail)');
  });

  it('for a question nobody can receive says to choose or ask you', () => {
    const prompt = followUpPrompt(step, 'unaskable', undefined, 'no person named zed');
    expect(prompt).toContain("couldn't be asked (no person named zed)");
    expect(prompt).toContain('Choose yourself');
    expect(prompt).toContain('ask `you`');
    expect(followUpPrompt(step, 'unaskable')).toContain('no such addressee');
  });

  it('asks for no OUTPUTS when the step gives nothing', () => {
    expect(followUpPrompt(stepOf(PASS_FAIL), 'missing')).not.toContain('OUTPUTS:');
  });
});
