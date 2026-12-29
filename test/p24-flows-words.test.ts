// P24 (words to a flow) checks on flow files: the shipped example checks clean, every kind of
// error gets its line and its fix, `explain` and `flow start --dry-run` mark the defaults,
// `create flow -` writes the file and records it in file history, `flow list` and `flow schema`.
// The checker is pure and tested directly; the commands run in-process on a scratch colony. No
// model is called.
// Covers FR-18.01, FR-18.02, FR-18.04, FR-18.05, FR-18.06, FR-18.07, FR-18.08, FR-18.09.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { nearestModel } from '../src/files/nearest.js';
import { checkFlow, summary, type Known } from '../src/flows/check.js';
import { explainFlow } from '../src/flows/explain.js';
import { parseFlow } from '../src/flows/parse.js';
import { FLOW_KEYS, STEP_KEYS, schemaJson, type Finding } from '../src/flows/schema.js';
import { snapshotOf } from '../src/flows/version.js';
import { LANES, core, ok } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { noStore } from './fake-store.js';
import { cli, folder } from './work-helpers.js';

const EXAMPLES = path.join(REPO_DIR, 'examples', 'flows');

const KNOWN: Known = { persons: ['ana'], processes: ['nightly'], lanes: ['claude-code/haiku'] };

function check(source: string): Finding[] {
  return checkFlow(parseFlow(source, 'test.toml'), KNOWN);
}

/** The 1-based line of the first line holding `text`. */
function lineOf(source: string, text: string, last = false): number {
  const lines = source.split('\n');
  const at = last
    ? lines.findLastIndex((line) => line.includes(text))
    : lines.findIndex((line) => line.includes(text));
  if (at === -1) throw new Error(`no line holds ${text}`);
  return at + 1;
}

/** A colony with the lanes the examples use. */
async function colony(): Promise<string> {
  const home = await folder();
  appendFileSync(
    path.join(home, 'lanes.toml'),
    ['opus', 'sonnet', 'haiku']
      .map(
        (model) =>
          `\n[lanes."claude-code/${model}"]\ntool = "claude-code"\nmodel = "${model}"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "cheap"\n`,
      )
      .join(''),
  );
  return home;
}

describe('the example flow checks clean (P24 point 10)', () => {
  const names = ['summary'];

  it('ships one example, summary', () => {
    const files = readdirSync(EXAMPLES).filter((file) => file.endsWith('.toml'));
    expect(files.sort()).toEqual(names.map((name) => `${name}.toml`).sort());
  });

  it.each(names)('%s has no errors and no warnings in a colony with its lanes', async (name) => {
    const home = await colony();
    const result = await cli(home, [
      'flow',
      'check',
      '-f',
      path.join(EXAMPLES, `${name}.toml`),
      '--json',
    ]);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ errors: 0, warnings: 0, findings: [] });
  });

  it('uses no sketch keys and no person names, so it works in any colony', () => {
    for (const name of names) {
      const parsed = parseFlow(readFileSync(path.join(EXAMPLES, `${name}.toml`), 'utf8'), name);
      for (const step of parsed.steps) {
        for (const sketch of ['fanout', 'join', 'on_worker_error', 'flow']) {
          expect(step.raw[sketch], `${name}/${step.id}: ${sketch}`).toBeUndefined();
        }
        const who = step.raw['who'];
        if (typeof who === 'string') expect(who).toMatch(/^claude-code\//);
      }
    }
  });
});

describe('each kind of error has its line and its fix (P24 point 4)', () => {
  interface Case {
    name: string;
    source: string;
    /** The text of the line the error is on. */
    at?: string;
    what: RegExp;
    fix: RegExp;
    key?: string;
    last?: boolean;
  }
  const cases: Case[] = [
    {
      name: 'a TOML syntax error',
      source: 'name = "a"\n[[step]\nwho = "ana"\n',
      what: /isn't valid TOML/,
      fix: /fix the syntax at line 2/,
    },
    {
      name: 'no steps',
      source: 'name = "a"\n',
      what: /no steps/,
      fix: /\[\[step\]\]/,
    },
    {
      name: '`step` that is not a list',
      source: 'name = "a"\nstep = "x"\n',
      at: 'step = "x"',
      what: /`step` must be a list/,
      fix: /\[\[step\]\]/,
      key: 'step',
    },
    {
      name: 'an unknown key near a known one',
      source: '[[step]]\nwho = "ana"\ndose = "x"\n',
      at: 'dose',
      what: /unknown key `dose`/,
      fix: /did you mean `does`/,
      key: 'dose',
    },
    {
      name: 'an unknown key near nothing',
      source: '[[step]]\nwho = "ana"\nzzzzzzzzzz = 1\n',
      at: 'zzzzzzzzzz',
      what: /unknown key `zzzzzzzzzz`/,
      fix: /flow schema/,
    },
    {
      name: 'a flow key in a step',
      source: '[[step]]\nwho = "ana"\nwatchers = ["ana"]\n',
      at: 'watchers',
      what: /`watchers` is a flow key, not a step key/,
      fix: /move `watchers` above the first \[\[step\]\]/,
    },
    {
      name: 'a step key at flow level',
      source: 'name = "a"\ntools = "read"\n[[step]]\nwho = "ana"\n',
      at: 'tools = "read"',
      what: /`tools` is a step key, not a flow key/,
      fix: /move `tools` into the step/,
    },
    {
      name: 'a wrong type',
      source: '[[step]]\nwho = "ana"\ntools = 3\n',
      at: 'tools = 3',
      what: /`tools` must be one of/,
      fix: /write `tools` as/,
      key: 'tools',
    },
    {
      name: 'a wrong type of `gets`',
      source: '[[step]]\nwho = "ana"\ngets = "plan"\n',
      at: 'gets = "plan"',
      what: /`gets` must be a list of strings/,
      fix: /write `gets` as/,
    },
    {
      name: 'a step with none of who, cmd and flow',
      source: '[[step]]\ndoes = "think"\n',
      what: /none of `who`, `cmd` and `flow`/,
      fix: /add `who = /,
    },
    {
      name: 'a step with two of them',
      source: '[[step]]\nwho = "ana"\ncmd = "ls"\n',
      at: 'cmd = "ls"',
      what: /`who` and `cmd`: only one is allowed/,
      fix: /keep one of/,
    },
    {
      name: 'a duplicate step id',
      source: '[[step]]\nid = "a"\nwho = "ana"\n\n[[step]]\nid = "a"\nwho = "ana"\n',
      at: 'id = "a"',
      last: true,
      what: /step id `a` is used twice/,
      fix: /its own `id/,
    },
    {
      name: 'an explicit id that collides with an earlier default id',
      source: '[[step]]\nwho = "ana"\n\n[[step]]\nid = "s1"\nwho = "ana"\n',
      what: /step id `s1` is used twice.*its default id/,
      fix: /its own `id/,
    },
    {
      name: 'a `next` naming no step',
      source: '[[step]]\nid = "build"\nwho = "ana"\nnext = "bild"\n',
      at: 'next = "bild"',
      what: /`next` names `bild`, which is no step/,
      fix: /did you mean `build`/,
      key: 'next',
    },
    {
      name: 'a `next` map for an answer the step cannot give',
      source:
        '[[step]]\nid = "r"\nwho = "ana"\nanswers = ["pass", "fail"]\nnext = { pas = "end", fail = "r" }\n',
      at: 'next = {',
      what: /`next` maps `pas`, which the step can't give/,
      fix: /did you mean `pass`/,
    },
    {
      name: '`fail` used as a `next` target',
      source: '[[step]]\nwho = "ana"\nnext = "fail"\n',
      at: 'next = "fail"',
      what: /`fail` is an answer, never a `next` target/,
      fix: /next = \{ fail = /,
    },
    {
      name: 'a `you` step mapping `next` with no answers beyond done',
      source: '[[step]]\nid = "ask"\nwho = "you"\nnext = { yes = "end", no = "escalate" }\n',
      at: 'next = {',
      what: /a `you` step maps `next` by answer but gives no answer beyond `done`/,
      fix: /answers = \["yes", "no"\]/,
    },
    {
      name: 'a `loop.then` naming nothing',
      source: '[[step]]\nwho = "ana"\nloop = { max = 2, then = "nowhere" }\n',
      at: 'loop =',
      what: /`loop.then` names `nowhere`/,
      fix: /use a step id, one of this step's answers/,
    },
    {
      name: 'an `on_error.then` naming nothing',
      source: '[[step]]\nwho = "ana"\non_error = { retries = 1, then = "nowhere" }\n',
      at: 'on_error',
      what: /`on_error.then` names `nowhere`/,
      fix: /another/,
    },
    {
      name: "a `timeout.after` that can't be read",
      source: '[[step]]\nwho = "ana"\ntimeout = { after = "soon", then = "end" }\n',
      at: 'timeout =',
      what: /`timeout.after` = "soon" is no time/,
      fix: /`30s`, `15m`, `24h`/,
    },
    {
      name: 'an empty `session:`',
      source: '[[step]]\nwho = "session:"\n',
      at: 'who = "session:"',
      what: /`session:` names no session/,
      fix: /session:<id>/,
    },
  ];

  it.each(cases)('$name', (one) => {
    const errors = check(one.source).filter((finding) => finding.level === 'error');
    const match = errors.find((finding) => one.what.test(finding.what));
    expect(match, JSON.stringify(errors)).toBeDefined();
    expect(match!.fix).toMatch(one.fix);
    if (one.key !== undefined) expect(match!.key).toBe(one.key);
    if (one.at !== undefined) expect(match!.line).toBe(lineOf(one.source, one.at, one.last));
    // A syntax error stops the check there: it is the only finding.
    if (/valid TOML/.test(match!.what)) expect(match!.line).toBe(2);
  });

  it('accepts what the plan lists as valid edge cases (no errors)', () => {
    const source = [
      '[[step]]',
      'id = "pick"',
      'who = { pick = ["ana", "claude-code/haiku"], where = "idle" }',
      'answers = ["go", "stop"]',
      'next = { go = "work", blocked = "end", "needs-decision" = "end" }',
      '',
      '[[step]]',
      'id = "work"',
      'who = "ana"',
      'answers = ["done", "again"]',
      'timeout = { after = "10m", retries = 0, then = "again" }',
      'on_error = { then = "another" }',
      'on_worker_error = { then = "lost" }',
      'next = { again = "revise" }',
      'gives = ["plan"]',
      '',
      '[[step]]',
      'id = "revise"',
      'who = "ana"',
      'gets = ["plan@work"]',
      'loop = { max = 2, then = "end" }',
    ].join('\n');
    const findings = check(source);
    expect(summary(findings).errors, JSON.stringify(findings)).toBe(0);
  });

  it('reports each error with a line, a step and a fix, so none is left bare', () => {
    const findings = check(
      '[[step]]\nid = "a"\nwho = "ana"\nbogus = 1\nnext = "zzz"\n\n[[step]]\nid = "a"\ndoes = "x"\n',
    );
    const errors = findings.filter((finding) => finding.level === 'error');
    expect(errors.length).toBeGreaterThanOrEqual(3);
    for (const finding of errors) {
      expect(finding.line, finding.what).toBeGreaterThan(0);
      expect(finding.fix.length, finding.what).toBeGreaterThan(0);
    }
  });
});

describe('warnings never fail a check (P24 point 4)', () => {
  function warnings(source: string): Finding[] {
    const findings = check(source);
    expect(summary(findings).errors, JSON.stringify(findings)).toBe(0);
    return findings.filter((finding) => finding.level === 'warning');
  }

  it.each([
    [
      'a `gets` no step gives',
      '[[step]]\nwho = "ana"\ngets = ["ghost"]\n',
      /`gets` names `ghost`/,
      'gets',
    ],
    [
      'an unknown actor',
      '[[step]]\nwho = "anna"\n',
      /`anna` is no known person, process or lane/,
      'who',
    ],
    [
      'a step no path reaches',
      '[[step]]\nid = "a"\nwho = "ana"\nnext = "end"\n\n[[step]]\nid = "b"\nwho = "ana"\n',
      /no path reaches step `b`/,
      undefined,
    ],
    [
      'a loop with no `loop` key',
      '[[step]]\nid = "a"\nwho = "ana"\n\n[[step]]\nid = "b"\nwho = "ana"\nanswers = ["ok", "no"]\nnext = { ok = "end", no = "a" }\n',
      /goes back to `a` with no `loop`.*default `loop_max` of 3/,
      'next',
    ],
    [
      'fanout (not read)',
      '[[step]]\nwho = "ana"\nfanout = { n = 2 }\n',
      /`fanout` is not read/,
      'fanout',
    ],
    ['join (not read)', '[[step]]\nwho = "ana"\njoin = "all"\n', /`join` is not read/, 'join'],
    [
      'on_worker_error (not read)',
      '[[step]]\nwho = "ana"\non_worker_error = { then = "lost" }\n',
      /`on_worker_error` is not read/,
      'on_worker_error',
    ],
    [
      'who = { pick } (a sketch)',
      '[[step]]\nwho = { pick = ["ana"] }\n',
      /`who = \{ pick \}` is a sketch/,
      'who',
    ],
    [
      'a parallel `next` list',
      '[[step]]\nid = "a"\nwho = "ana"\nnext = ["b", "c"]\n\n[[step]]\nid = "b"\nwho = "ana"\n\n[[step]]\nid = "c"\nwho = "ana"\n',
      /goes to the first of them/,
      'next',
    ],
    ['a sub-flow', '[[step]]\nflow = "other"\n', /can't be another flow/, 'flow'],
    [
      'a SIDE line in the brief',
      '[[step]]\nwho = "ana"\ndoes = """\nwork\nSIDE: note this\n"""\n',
      /names a `SIDE` or `RETRY` line/,
      'does',
    ],
    [
      'a `gets` name@step whose step does not give it',
      '[[step]]\nid = "a"\nwho = "ana"\n\n[[step]]\nid = "b"\nwho = "ana"\ngets = ["plan@a"]\n',
      /step `a` doesn't give `plan`/,
      'gets',
    ],
  ] as const)('%s', (_name, source, what, key) => {
    const found = warnings(source).find((finding) => what.test(finding.what));
    expect(found, JSON.stringify(check(source))).toBeDefined();
    expect(found!.fix.length).toBeGreaterThan(0);
    if (key !== undefined) expect(found!.key).toBe(key);
    expect(found!.line).toBeGreaterThan(0);
  });

  it('a list of tools is said and run as the smallest level that covers it; an unknown name is an error', () => {
    const flow = (tools: string): string =>
      `[[step]]\nwho = "ana"\ntools = ${tools}\ngets = ["input"]\n`;
    const listed = flow('["Read", "Grep"]');
    expect(check(listed)).toEqual([
      expect.objectContaining({
        level: 'warning',
        key: 'tools',
        line: 3,
        fix: 'write `tools = "read"`',
      }),
    ]);
    expect(explainFlow(parseFlow(listed, 'test.toml')).steps[0]!.tools.value).toBe('read');
    expect(snapshotOf(listed, 'test').steps[0]!.tools).toBe('read');
    expect(check(flow('["Read", "WebFetch"]'))).toEqual([
      expect.objectContaining({
        level: 'error',
        key: 'tools',
        what: expect.stringContaining('`WebFetch`') as string,
      }),
    ]);
  });

  it('does not warn about a cmd step or tools = "full" (they are listed by --dry-run instead)', () => {
    expect(
      warnings('[[step]]\ncmd = "pnpm test"\n\n[[step]]\nwho = "ana"\ntools = "full"\n'),
    ).toEqual([]);
  });

  it('suggests the nearest actor for a misspelling', () => {
    const found = warnings('[[step]]\nwho = "anna"\n').find((finding) => /anna/.test(finding.what));
    expect(found!.fix).toMatch(/did you mean `ana`/);
  });

  it('suggests a model of the same family only, whatever its version or its tool is called', () => {
    const lanes = [
      'claude-code/claude-fable-5',
      'claude-code/haiku',
      'codex/gpt-6-sol',
      'codex/gpt-6-luna',
      'opencode/opencode/big-pickle-2',
    ];
    const near = (name: string): string | undefined => nearestModel(name, lanes);
    expect(near('claude-code/claude-haiku-3')).toBe('claude-code/haiku');
    expect(near('claude/haiku')).toBe('claude-code/haiku');
    expect(near('claude-code/hiaku')).toBe('claude-code/haiku');
    expect(near('codex/gpt-5-luna')).toBe('codex/gpt-6-luna');
    expect(near('opencode/big-pickel')).toBe('opencode/opencode/big-pickle-2');
    // None of its family, or no telling which: no guess.
    expect(near('claude-code/claude-opus-3')).toBeUndefined();
    expect(near('codex/gpt-6')).toBeUndefined();
    expect(near('nonesuch/model')).toBeUndefined();
    // A name of numbers only has no family, so it is never what was meant.
    expect(nearestModel('codex/4o', ['codex/o3'])).toBeUndefined();
    expect(nearestModel('codex', ['codex/o3'])).toBeUndefined();

    const fixOf = (who: string): string =>
      checkFlow(parseFlow(`[[step]]\nwho = "${who}"\n`, 'test.toml'), { ...KNOWN, lanes }).find(
        (finding) => finding.key === 'who',
      )!.fix;
    // Also with another sign for the slash; a person's name gets a person's advice.
    expect(fixOf('claude-code-claude-haiku-3')).toBe(fixOf('claude-code/claude-haiku-3'));
    expect(fixOf('claude-code-claude-opus-3')).not.toContain('did you mean');
    expect(fixOf('claude-code/claude-haiku-3')).toBe(
      'did you mean `claude-code/haiku`? otherwise use a model from `antctl status --lanes`',
    );
    expect(fixOf('claude-code/claude-opus-3')).toBe('use a model from `antctl status --lanes`');
  });
});

describe('a step’s person or process, with its kind before the name', () => {
  const whoOf = (who: string): Finding | undefined =>
    check(`[[step]]\nwho = "${who}"\n`).find((finding) => finding.key === 'who');

  it('is known as the engine knows it', () => {
    for (const who of ['ana', 'person:ana', 'nightly', 'process:nightly', 'person:nightly']) {
      expect(whoOf(who), who).toBeUndefined();
    }
    // A process of a person's name isn't there, nor a person of a model's.
    expect(whoOf('process:ana')).toBeDefined();
    expect(whoOf('person:claude-code/haiku')).toBeDefined();
  });

  it('is advised to be made as what it is, under its bare name', () => {
    expect(whoOf('process:audits')?.fix).toContain('`antctl create process audits`');
    expect(whoOf('person:marguerite')?.fix).toContain('`antctl create person marguerite`');
    expect(whoOf('process:nightli')?.fix).toContain('did you mean `nightly`');
  });
});

describe('an input no step gets is warned about', () => {
  const unread = {
    level: 'warning',
    key: 'gets',
    step: 's1',
    what: "no step gets the flow's input, so what it is started with reaches no one",
    fix: 'add `gets = ["input"]` to this step',
  };

  it('is one warning on the first step when no step gets "input"', () => {
    const findings = check('name = "a"\n\n[[step]]\nwho = "ana"\n');
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ...unread, line: 3 });
  });

  it.each([
    ['the first step gets "input"', '[[step]]\nwho = "ana"\ngets = ["input"]\n'],
    ['a step gets "input@…"', '[[step]]\nwho = "ana"\ngets = ["input@s1"]\n'],
    ['a later step gets it', '[[step]]\nwho = "ana"\n\n[[step]]\nwho = "ana"\ngets = ["input"]\n'],
    ['the flow has a `when`', 'when = "nightly"\n\n[[step]]\nwho = "ana"\n'],
    ['the first step is a `cmd`', '[[step]]\ncmd = "ls"\n\n[[step]]\nwho = "ana"\n'],
  ])('is not given when %s', (_name, source) => {
    expect(check(source).filter((finding) => finding.what === unread.what)).toEqual([]);
  });
});

/** A flow of one step with `keys` as the flow's own lines, from line 2 on. */
const withKeys = (...keys: string[]): string =>
  ['name = "a"', ...keys, '', '[[step]]', 'who = "ana"', 'gets = ["input"]', ''].join('\n');

const NOT_RUN = {
  when: {
    what: 'only a schedule starts a flow by itself, and this `when` has none, so nothing starts it',
    fix: 'write `when = { schedule = "0 7 * * 1-5", project = "<name>" }`, or start it by hand: `antctl flow start <name>`',
  },
  watchers: {
    what: "`watchers` isn't run yet: nobody is woken by this flow",
    fix: 'remove `watchers`',
  },
  caps: { what: "`caps` isn't run yet: nothing limits this flow run", fix: 'remove `caps`' },
  driver: {
    what: '`driver` = "other" isn\'t run yet: only "harness" moves a flow',
    fix: 'remove `driver`, or set it to "harness"',
  },
} as const;

const notRun = (key: keyof typeof NOT_RUN, line: number) => ({
  level: 'warning',
  key,
  line,
  ...NOT_RUN[key],
});

describe("flow keys that aren't run yet are warned about", () => {
  it.each([
    ['when', 'when = "nightly"'],
    ['when', 'when = { task_kind = "A" }'],
    ['watchers', 'watchers = ["ana"]'],
    ['caps', 'caps = { cost = 5 }'],
    ['driver', 'driver = "other"'],
  ] as const)('`%s` written as %s gives one warning on its own line', (key, written) => {
    const findings = check(withKeys('input = "x"', written));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject(notRun(key, 3));
  });

  it('`[caps]` written as a table header warns at the line of the header', () => {
    const findings = check(
      'name = "a"\ninput = "x"\n\n[caps]\ncost = 5\n\n[[step]]\nwho = "ana"\ngets = ["input"]\n',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject(notRun('caps', 4));
  });

  it('says nothing about `driver = "harness"`', () => {
    expect(check(withKeys('driver = "harness"'))).toEqual([]);
  });

  it.each([
    ['when', 'when = 3'],
    ['watchers', 'watchers = 3'],
    ['caps', 'caps = 3'],
    ['driver', 'driver = 3'],
  ])('a `%s` of the wrong shape is an error and not also a warning', (key, written) => {
    const findings = check(withKeys('input = "x"', written));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ level: 'error', key, line: 3 });
    expect(findings[0]!.what).not.toContain("isn't run yet");
  });

  it('gives several of them in line order', () => {
    const findings = check(
      withKeys('driver = "other"', 'caps = { cost = 5 }', 'watchers = ["ana"]', 'when = "x"'),
    );
    expect(findings).toHaveLength(4);
    expect(findings).toMatchObject([
      notRun('driver', 2),
      notRun('caps', 3),
      notRun('watchers', 4),
      notRun('when', 5),
    ]);
  });
});

const UNRUN = [
  'name = "unrun"',
  'when = { task_kind = "A" }',
  'driver = "other"',
  'watchers = ["ana"]',
  'caps = { cost = 5 }',
  '',
  '[[step]]',
  'id = "think"',
  'who = "claude-code/haiku"',
  'does = "Think."',
  '',
].join('\n');

describe("a saved flow with keys that aren't run yet", () => {
  it('is said so by `flow list` and `flow explain`, keeps its values and still starts dry', async () => {
    const home = await colony();
    const saved = await withStdin(home, ['create', 'flow', 'unrun', '-f', '-'], UNRUN);
    expect(saved.code, saved.stderr).toBe(0);

    const listed = await ok(home, ['flow', 'list']);
    expect(listed).toMatch(/^ {2}unrun: 1 step, .*; starts by hand$/m);

    const lines = (await ok(home, ['flow', 'explain', 'unrun'])).split('\n');
    expect(lines).toContain('  starts: by hand');
    expect(lines).toContain('  driver: other (not run yet)');
    expect(lines).toContain('  watchers: ana (not run yet)');
    expect(lines).toContain('  caps: { cost = 5 } (not run yet)');

    const json = JSON.parse(await ok(home, ['flow', 'explain', 'unrun', '--json'])) as unknown;
    expect(json).toMatchObject({
      when: { task_kind: 'A' },
      watchers: ['ana'],
      caps: { cost: 5 },
    });

    const dry = await cli(home, ['flow', 'start', 'unrun', '--dry-run']);
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
  });

  it('leaves an ordinary flow explained with no "not run yet"', async () => {
    const home = await colony();
    await withStdin(home, ['create', 'flow', 'small', '-f', '-'], NIGHTLY);
    const text = await ok(home, ['flow', 'explain', 'small']);
    expect(text).toContain('  starts: by hand\n');
    expect(text).not.toContain('not run yet');
    expect(text).not.toContain("isn't run yet");
  });
});

describe('flow check on the command line (P24 point 4)', () => {
  it('prints each finding with its line and fix, and exits non-zero only for an error', async () => {
    const home = await colony();
    const bad = path.join(tempDir(), 'bad.toml');
    writeFileSync(bad, '[[step]]\nwho = "claude-code/haiku"\nnext = "bild"\ngets = ["input"]\n');
    const failed = await cli(home, ['flow', 'check', '-f', bad]);
    expect(failed.code).not.toBe(0);
    expect(failed.stdout).toMatch(/error \(line 3, step s1, key next\)/);
    expect(failed.stdout).toMatch(/fix: /);
    expect(failed.stdout).toMatch(/1 error, 0 warnings/);

    const warned = path.join(tempDir(), 'warn.toml');
    writeFileSync(warned, '[[step]]\nwho = "nobody"\ngets = ["input"]\n');
    const passed = await cli(home, ['flow', 'check', '-f', warned]);
    expect(passed.code, passed.stderr).toBe(0);
    expect(passed.stdout).toMatch(/warning \(line 2, step s1, key who\)/);
  });
});

/** `antctl <argv>` in this process with `stdin` as what stdin holds. */
async function withStdin(home: string, argv: string[], stdin: string) {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
    env: {},
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    readAll: () => Promise.resolve(stdin),
  } as never);
  return { code, stdout, stderr };
}

/** `flow explain -f -` of a script given as `script`: its text, which must explain cleanly. */
async function explainedScript(home: string, script: string): Promise<string> {
  const result = await withStdin(home, ['flow', 'explain', '-f', '-'], script);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

const NIGHTLY = [
  '# a small flow, written by hand',
  'name = "small"',
  '',
  '[[step]]',
  'id = "think"',
  'who = "claude-code/haiku"',
  'does = "Think it over."',
  'gets = ["input"]',
  'gives = ["thoughts"]',
  '',
  '[[step]]',
  'id = "decide"',
  'who = "claude-code/haiku"',
  'does = "Decide."',
  'gets = ["thoughts"]',
  'answers = ["yes", "no"]',
  'next = { yes = "end", no = "think" }',
  'loop = { max = 2 }',
  '',
].join('\n');

describe('create flow, flow list, explain and --dry-run (P24 points 5 to 8)', () => {
  it('`create flow <name> -f -` writes flows/<name>.toml as given and records it in file history', async () => {
    const home = await colony();
    const created = await withStdin(home, ['create', 'flow', 'small', '-f', '-'], NIGHTLY);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toMatch(/created flow small in flows\/small\.toml/);
    expect(created.stdout).toMatch(/0 errors, 0 warnings/);
    const file = path.join(home, 'flows', 'small.toml');
    // Written as given: the comment stays.
    expect(readFileSync(file, 'utf8')).toBe(NIGHTLY);
    const ledger = await core(home);
    try {
      const changes = await ledger.fileChanges('flows/small.toml');
      expect(changes).toHaveLength(1);
      expect(changes[0]!.body).toMatchObject({ path: 'flows/small.toml', change: 'created' });
    } finally {
      await ledger.close();
    }
    // `history` finds it too, and a replacement keeps the old one in history.
    const again = await withStdin(
      home,
      ['create', 'flow', 'small', '-f', '-'],
      `${NIGHTLY}# edit\n`,
    );
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/replaced flow small .* file history keeps the old one/);
    const history = await ok(home, ['history', 'flows/small.toml']);
    expect(history.trim().split('\n')).toHaveLength(2);
  });

  it('saves a flow with errors anyway and says so, but refuses a name that is not a name', async () => {
    const home = await colony();
    const saved = await withStdin(
      home,
      ['create', 'flow', 'broken', '-f', '-'],
      '[[step]]\nnext = "x"\n',
    );
    expect(saved.code, saved.stderr).toBe(0);
    expect(saved.stdout).toMatch(/it's saved, and a start refuses it until the errors are fixed/);
    expect(existsSync(path.join(home, 'flows', 'broken.toml'))).toBe(true);
    const bad = await withStdin(home, ['create', 'flow', 'Bad Name', '-f', '-'], NIGHTLY);
    expect(bad.code).not.toBe(0);
    expect(existsSync(path.join(home, 'flows', 'Bad Name.toml'))).toBe(false);
  });

  it('`flow list` shows your flows with counts and when, then the examples with their copy command', async () => {
    const home = await colony();
    await withStdin(home, ['create', 'flow', 'small', '-f', '-'], NIGHTLY);
    const listed = await ok(home, ['flow', 'list']);
    expect(listed).toMatch(/Your flows\n\s+small: 2 steps, 0 errors, 0 warnings; starts by hand/);
    expect(listed).toMatch(/Examples\n/);
    expect(listed).toMatch(/antctl create flow summary -f .*summary\.toml/);
  });

  it('`flow explain` says each step in words and marks what is a default', async () => {
    const home = await colony();
    await withStdin(home, ['create', 'flow', 'small', '-f', '-'], NIGHTLY);
    const text = await ok(home, ['flow', 'explain', 'small']);
    expect(text).toMatch(/^Flow small/m);
    expect(text).toMatch(/starts: by hand/);
    expect(text).toMatch(/driver: harness \(default\)/);
    expect(text).toMatch(/1\. think: claude-code\/haiku/);
    expect(text).toMatch(/brief: Think it over\./);
    expect(text).toMatch(/gets input; gives thoughts/);
    // A default that applied is marked; a value the file wrote is not.
    expect(text).toMatch(/answers: done \(default\)/);
    expect(text).toMatch(/next: goes to decide \(default\)/);
    expect(text).toMatch(/base: slim below full, else full \(default\)/);
    expect(text).toMatch(/on error: 1 retries \(default\), then escalate \(default\)/);
    expect(text).toMatch(/answers: yes, no\n/);
    expect(text).toMatch(/next: yes -> end; no -> think\n/);
    expect(text).toMatch(/loop: up to 2, then escalate \(default\)/);
    // The same as fields.
    const json = JSON.parse(await ok(home, ['flow', 'explain', 'small', '--json'])) as {
      name: string;
      driver: { value: string; default: boolean };
      steps: {
        id: string;
        answers: { value: string[]; default: boolean };
        loop?: { max: { value: number; default: boolean } };
      }[];
    };
    expect(json.name).toBe('small');
    expect(json.driver).toEqual({ value: 'harness', default: true });
    expect(json.steps.map((step) => [step.id, step.answers.default])).toEqual([
      ['think', true],
      ['decide', false],
    ]);
    expect(json.steps[1]!.loop?.max).toEqual({ value: 2, default: false });
  });

  it('`flow explain` of a file that is not TOML names the line instead of crashing', async () => {
    const home = await colony();
    const result = await withStdin(home, ['flow', 'explain', '-f', '-'], 'name = "a"\n[[step]\n');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/line 2/);
  });

  it('`flow explain` of a script shows the plain constants it names, and only those', async () => {
    const home = await colony();
    const script = [
      '// for: runs the checks',
      "const CHECK = 'npm test';",
      'const LINT = `node tools/lint.mjs`;',
      "const WHO = 'claude-code/haiku';",
      'const BOTH = `${LINT} --fix`;',
      'await cmd(CHECK);              // a remark',
      'await cmd(`${LINT} --fix`);',
      'await cmd(BOTH);',
      "agent('look', { who: WHO });",
    ].join('\n');
    const text = await explainedScript(home, script);
    expect(text).toMatch(/agents it names: claude-code\/haiku\n/);
    expect(text).toMatch(/commands it runs: npm test · node tools\/lint\.mjs --fix\n/);
    // `flow start --dry-run` of the same script says the same, and starts nothing.
    const dry = await withStdin(home, ['flow', 'start', '-f', '-', '--dry-run'], script);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(/agents it names: claude-code\/haiku\n/);
    expect(dry.stdout).toMatch(/commands it runs: npm test · node tools\/lint\.mjs --fix\n/);
  });

  it('`flow explain` of a script leaves what is not plain as it is written', async () => {
    const home = await colony();
    const script = [
      "const MIX = 'npm ' + 'test';",
      'const ENV = `${process.env.NODE_ENV} run`;',
      "const ONE = 'npm run one';",
      'const ONE_AGAIN = `${ONE}`;',
      "const SHADOWED = 'npm run shadowed';",
      'async function run(SHADOWED) { return cmd(SHADOWED); }',
      "const TWICE = 'npm run twice';",
      "{ const TWICE = 'npm run other'; cmd(TWICE); }",
      'await cmd(MIX);',
      'await cmd(ENV);',
      'await cmd(`${ENV} --x`);',
      'await cmd(ONE_AGAIN);',
      'await cmd("echo SHADOWED");',
    ].join('\n');
    const text = await explainedScript(home, script);
    expect(text).toMatch(/commands it runs: \$\{ENV\} --x · npm run one · echo SHADOWED/);
    expect(text).not.toMatch(
      /MIX|npm test|process\.env|npm run shadowed|npm run twice|npm run other/,
    );
  });

  it('`flow start --dry-run` is explain plus models, defaults, cost, input and what cannot be forecast', async () => {
    const home = await colony();
    await withStdin(home, ['create', 'flow', 'small', '-f', '-'], NIGHTLY);
    const text = await ok(home, ['flow', 'start', 'small', '--dry-run', '--input', 'hello']);
    expect(text).toMatch(/^Flow small/m);
    expect(text).toMatch(/Dry run: nothing starts\./);
    expect(text).toMatch(/think: calls a model; tokens no history/);
    expect(text).toMatch(
      /defaults: tools are the actor's own setting; base is slim below full, else full; answers are done; next goes to decide/,
    );
    expect(text).toMatch(/Tokens: no history for any model step\./);
    expect(text).toMatch(/Input: 5 B, inlined\./);
    expect(text).not.toMatch(/\$\d/);
    expect(text).toMatch(/Can't be forecast\n\s+decide: it goes back to an earlier step/);
    // Nothing started: no flow run exists.
    expect(await ok(home, ['flow', 'runs'])).toMatch(/no flow runs yet/);
    const json = JSON.parse(await ok(home, ['flow', 'start', 'small', '--dry-run', '--json'])) as {
      flow: string;
      dryRun: { steps: { id: string; callsModel: boolean; defaults: string[] }[] };
    };
    expect(json.flow).toBe('small');
    expect(json.dryRun.steps.map((step) => [step.id, step.callsModel])).toEqual([
      ['think', true],
      ['decide', true],
    ]);
    expect(json.dryRun.steps[0]!.defaults.length).toBeGreaterThan(0);
  });

  it('`flow start --dry-run` measures an input over the inline limit and says it is raised to read', async () => {
    const home = await colony();
    await withStdin(home, ['create', 'flow', 'small', '-f', '-'], NIGHTLY);
    const big = path.join(tempDir(), 'big.txt');
    writeFileSync(big, 'x'.repeat(40 * 1024));
    const text = await ok(home, ['flow', 'start', 'small', '--dry-run', '--input-file', big]);
    expect(text).toMatch(/Input: 40 KB, over 32 KB/);
  });

  it('`flow start --dry-run` lists a cmd step and full tools, and runs no model for a cmd step', async () => {
    const home = await colony();
    const source =
      '[[step]]\nid = "run"\ncmd = "pnpm test"\n\n[[step]]\nid = "fix"\nwho = "claude-code/haiku"\ntools = "full"\n';
    await withStdin(home, ['create', 'flow', 'ops', '-f', '-'], source);
    const text = await ok(home, ['flow', 'start', 'ops', '--dry-run']);
    expect(text).toMatch(/run: no model call; tokens none/);
    expect(text).toMatch(/Runs a command: run \(listed, never blocked\)/);
    expect(text).toMatch(/Full tools: fix \(listed, never blocked\)/);
  });
});

describe('flow schema lists the key table (P24 point 2)', () => {
  it('prints every flow and step key, sketches marked', async () => {
    const home = await colony();
    const text = await ok(home, ['flow', 'schema']);
    for (const key of [...FLOW_KEYS, ...STEP_KEYS]) {
      const label = key.sketch ? `${key.name} (sketch)` : key.name;
      expect(text, key.name).toContain(`  ${label}`);
      expect(text, key.name).toContain(key.meaning);
    }
    expect(text).toMatch(/Step keys \(exactly one of who, cmd, flow\)/);
  });

  it('gives the same table as JSON', async () => {
    const home = await colony();
    const json = JSON.parse(await ok(home, ['flow', 'schema', '--json'])) as ReturnType<
      typeof schemaJson
    >;
    expect(json.flow.map((key) => key.name)).toEqual(FLOW_KEYS.map((key) => key.name));
    expect(json.step.map((key) => key.name)).toEqual(STEP_KEYS.map((key) => key.name));
    expect(json.defaults).toMatchObject({ loop_max: 3 });
    // Every key the checker rejects as unknown is absent, and every one it knows is present.
    for (const key of ['who', 'cmd', 'flow', 'next', 'loop', 'on_error', 'timeout']) {
      expect(json.step.map((one) => one.name)).toContain(key);
    }
  });

  it('marks `watchers` and `caps` of the flow keys as sketches, and not `when` or `driver`', async () => {
    const home = await colony();
    const text = await ok(home, ['flow', 'schema']);
    const flowPart = text.slice(0, text.indexOf('Step keys'));
    const marked = [...flowPart.matchAll(/^ {2}(\S+) \(sketch\)/gm)].map((one) => one[1]);
    expect(marked).toEqual(['watchers', 'caps']);
    expect(flowPart).toMatch(/^ {2}driver {2}/m);

    const json = JSON.parse(await ok(home, ['flow', 'schema', '--json'])) as ReturnType<
      typeof schemaJson
    >;
    expect(json.flow.filter((key) => key.sketch === true).map((key) => key.name)).toEqual([
      'watchers',
      'caps',
    ]);
    const driver = json.flow.find((key) => key.name === 'driver')!;
    expect(driver.sketch).toBeUndefined();
    expect(driver.meaning).toContain('only "harness" runs today');
  });

  it('checks that the parser accepts every step key in the table', () => {
    // The checker reads the same table, so a key listed there is never "unknown".
    for (const key of STEP_KEYS) {
      const finding = check(`[[step]]\nwho = "ana"\n${key.name} = 1\n`).find(
        (one) => one.key === key.name && /unknown key|is a flow key/.test(one.what),
      );
      expect(finding, key.name).toBeUndefined();
    }
  });
});

// The lanes the goal helpers define stay in scope for a colony with persons.
void LANES;
