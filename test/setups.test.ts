// `antctl setups`, `setups show` and `setups use` with the shipped ready setups: what fits a folder,
// what `show` says without making anything, what `use` makes and records, and every refusal, which
// changes nothing (FR-16.20 to FR-16.24). No flow or agent is started.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { COMMAND, ENV_PREFIX } from '../src/name.js';
import { noStore } from './fake-store.js';
import { fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { projectFolder, type CliResult } from './work-helpers.js';

const EXAMPLES = path.join(REPO_DIR, 'dist', 'examples');
const NAMES = [
  'nightly-check',
  'parallel-agents',
  'plan-build-review',
  'reviewer',
  'second-opinion',
];

const MORE_LANES = `
[lanes."claude-code/sonnet"]
tool = "claude-code"
model = "sonnet"
vendor = "anthropic"
pool = "claude-plan"
tier = "mid"

[lanes."claude-code/opus"]
tool = "claude-code"
model = "opus"
vendor = "anthropic"
pool = "claude-plan"
tier = "strong"

[lanes."codex/terra"]
tool = "codex"
model = "terra"
vendor = "openai"
pool = "codex-plan"
tier = "mid"
`;

const ANTHROPIC = ['claude-code/haiku', 'claude-code/sonnet', 'claude-code/opus'];
const BOTH = [...ANTHROPIC, 'codex/luna', 'codex/terra'];

/** This process's environment without the variables of a run. */
const CLEAN = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith(ENV_PREFIX)),
);

/** A colony with cheap, mid and strong lanes, `lanes` of them ready. */
async function colony(lanes: string[] = BOTH, persons: string[] = []): Promise<string> {
  const home = await fleet(persons);
  appendFileSync(path.join(home, 'lanes.toml'), MORE_LANES);
  await withCore(home, (l) =>
    l.setLaneStates(lanes.map((lane) => ({ lane, installed: true, reason: 'a test' }))),
  );
  return home;
}

function gitFolder(home: string, name: string): string {
  const dir = projectFolder(home, name);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

/** `antctl <argv>` from `cwd`, with the built ready setups. */
async function at(
  home: string,
  cwd: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: { ...CLEAN, ...env },
    cwd,
    homedir: tempDir(),
    credentialStore: noStore,
    examplesDir: EXAMPLES,
  });
  return { code, stdout, stderr };
}

async function good(home: string, cwd: string, argv: string[]): Promise<string> {
  const result = await at(home, cwd, argv);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

/** Every file under `dir` with a hash of its content, the ledger's own files left out. */
function files(dir: string, under = ''): string[] {
  return readdirSync(path.join(dir, under))
    .sort()
    .flatMap((name) => {
      const rel = path.posix.join(under, name);
      if (name === '.git' || name.startsWith('ledger')) return [];
      const full = path.join(dir, rel);
      if (statSync(full).isDirectory()) return [`${rel}/`, ...files(dir, rel)];
      return [`${rel} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`];
    });
}

/** What a setup could change: persons and processes, projects, flow versions and files. */
async function state(home: string, folder: string) {
  const rows = await withCore(home, async (l) => ({
    agents: (await l.agents()).map((a) => `${a.ref} ${a.retiredAt === null ? 'live' : 'retired'}`),
    projects: (await l.projects()).map((p) => p.name),
    flows: (await l.history({ type: 'flow.version' })).length,
  }));
  return { ...rows, home: files(home), folder: files(folder) };
}

interface Listed {
  name: string;
  fits: boolean;
  missing: string[];
  models: Record<string, string>;
  description: string;
}

async function list(home: string, cwd: string): Promise<Record<string, Listed>> {
  const { setups } = JSON.parse(await good(home, cwd, ['setups', '--json'])) as {
    setups: Listed[];
  };
  return Object.fromEntries(setups.map((one) => [one.name, one]));
}

describe('setups: the list', () => {
  it('with two vendors ready all five fit, each with the models its slots would get', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    const found = await list(home, folder);
    expect(Object.keys(found).sort()).toEqual(NAMES);
    for (const one of Object.values(found)) {
      expect(one, one.name).toMatchObject({ fits: true, missing: [] });
      expect(one.description).not.toBe('');
    }
    expect(found['nightly-check']!.models).toEqual({ reader: 'claude-code/haiku' });
    expect(found['parallel-agents']!.models).toEqual({ builder: 'claude-code/sonnet' });
    expect(found['reviewer']!.models).toEqual({ reviewer: 'claude-code/haiku' });
    expect(found['second-opinion']!.models).toEqual({
      writer: 'claude-code/sonnet',
      reviewer: 'codex/luna',
    });
    expect(found['plan-build-review']!.models).toEqual({
      planner: 'claude-code/opus',
      checker: 'codex/terra',
      builder: 'claude-code/sonnet',
    });
    const text = await good(home, folder, ['setups']);
    expect(text).toContain('ready setups for this folder:');
    expect(text).not.toContain('these need something first:');
    expect(text).toContain('models: writer claude-code/sonnet, reviewer codex/luna');
    expect(text).toContain(`look at one: ${COMMAND} setups show <name>`);
  });

  it('with one vendor the two that need a second one say so', async () => {
    const home = await colony(ANTHROPIC);
    const found = await list(home, gitFolder(home, 'app'));
    for (const name of ['second-opinion', 'plan-build-review']) {
      expect(found[name]).toMatchObject({ fits: false, missing: ['needs a second vendor'] });
    }
    for (const name of ['nightly-check', 'parallel-agents', 'reviewer']) {
      expect(found[name]!.fits, name).toBe(true);
    }
  });

  it('outside git the ones that need it say so', async () => {
    const home = await colony();
    const folder = projectFolder(home, 'plain');
    const found = await list(home, folder);
    for (const name of NAMES.filter((one) => one !== 'reviewer')) {
      expect(found[name], name).toMatchObject({
        fits: false,
        missing: ['needs version control (git)'],
      });
    }
    expect(found['reviewer']!.fits).toBe(true);
    const text = await good(home, folder, ['setups']);
    expect(text).toContain('these need something first:');
    expect(text).toContain('needs version control (git)');
  });
});

interface Shown {
  missing: string[];
  models: Record<string, string>;
  harm: string[];
  open: { name: string }[];
  project: { name: string; add: boolean } | null;
}

describe('setups show', () => {
  it('makes nothing and adds no project, and the two vendors differ', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    const before = await state(home, folder);
    for (const [name, a, b] of [
      ['second-opinion', 'writer', 'reviewer'],
      ['plan-build-review', 'planner', 'checker'],
    ] as const) {
      const shown = JSON.parse(
        await good(home, folder, ['setups', 'show', name, '--json']),
      ) as Shown;
      const vendor = (lane: string): string => lane.split('/')[0]!;
      expect(vendor(shown.models[a]!)).not.toBe(vendor(shown.models[b]!));
      // A flow with no {{project}} in it has none to add.
      expect(shown.project).toBeNull();
    }
    const reviewer = JSON.parse(
      await good(home, folder, ['setups', 'show', 'reviewer', '--json']),
    ) as Shown;
    expect(reviewer.project).toEqual({ name: 'project-app', add: true });
    for (const name of NAMES) await good(home, folder, ['setups', 'show', name]);
    expect(await state(home, folder)).toEqual(before);
  });

  it("lists nightly-check's command, shell and schedule as harm, and the open blank", async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    const open = await good(home, folder, ['setups', 'show', 'nightly-check']);
    expect(open).toContain('--set test="..."');
    expect(open).toContain(`make it: ${COMMAND} setups use nightly-check --set test="..."`);

    const shown = JSON.parse(
      await good(home, folder, [
        ...['setups', 'show', 'nightly-check', '--json'],
        ...['--set', 'test=run-the-tests'],
      ]),
    ) as Shown;
    const harm = shown.harm.join('\n');
    expect(harm).toContain('run-the-tests');
    expect(harm).toContain('shell');
    expect(harm).toContain('0 3 * * *');
    const text = await good(home, folder, [
      ...['setups', 'show', 'nightly-check'],
      ...['--set', 'test=run-the-tests'],
    ]);
    expect(text).toContain('what in it can do harm:');
    expect(text.slice(text.indexOf('what in it can do harm:'))).toContain('run-the-tests');
  });
});

/** The `from` of the ledger's rows of `type` whose body names `name`. */
async function origins(home: string, type: string, key: string, name: string): Promise<unknown[]> {
  return withCore(home, async (l) =>
    (await l.history({ type }))
      .map((row) => row.body as Record<string, unknown>)
      .filter((body) => body[key] === name)
      .map((body) => body['from']),
  );
}

interface FlowStep {
  id: string;
  who?: string;
  cmd?: string;
}

const flowFile = (home: string, name: string): Record<string, unknown> =>
  parse(readFileSync(path.join(home, 'flows', `${name}.toml`), 'utf8'));
const steps = (home: string, name: string): FlowStep[] =>
  flowFile(home, name)['step'] as unknown as FlowStep[];

describe('setups use', () => {
  it('makes a person in a new project, added only by success, with its origin', async () => {
    const home = await colony();
    const folder = projectFolder(home, 'app');
    const before = await state(home, folder);
    const refused = await at(home, folder, [
      'setups',
      'use',
      'reviewer',
      '--model',
      'reviewer=no/x',
    ]);
    expect(refused.code).toBe(EXIT.refused);
    expect(await state(home, folder)).toEqual(before);

    const out = await good(home, folder, ['setups', 'use', 'reviewer']);
    expect(out).toContain('added project project-app');
    expect(out).toContain('added person reviewer');
    expect(out).toContain(`start it: ${COMMAND} assign reviewer --task "Review <file>."`);
    const after = await state(home, folder);
    expect(after.projects).toEqual(['project-app']);
    expect(after.agents).toEqual(['person:reviewer live']);
    expect(await origins(home, 'person.created', 'name', 'reviewer')).toEqual([
      'setups/reviewer@1.0.0',
    ]);
  });

  it('makes a flow that checks clean, with its origin and its start line', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    const out = await good(home, folder, [
      ...['setups', 'use', 'second-opinion'],
      ...['--set', 'test=run-the-tests'],
    ]);
    // Its fleet names no project, so none is added.
    expect(out).not.toContain('added project');
    expect(out).toContain(
      `start it: ${COMMAND} flow start second-opinion --input "<what to change>"`,
    );
    expect((await state(home, folder)).projects).toEqual([]);
    expect(await origins(home, 'flow.version', 'flow', 'second-opinion')).toEqual([
      'setups/second-opinion@1.0.0',
    ]);
    const check = JSON.parse(await ok(home, ['flow', 'check', 'second-opinion', '--json'])) as {
      errors: number;
      warnings: number;
    };
    expect(check).toMatchObject({ errors: 0, warnings: 0 });
  });

  it('a plain fleet apply of the same kinds of part records no origin', async () => {
    const home = await colony();
    const file = path.join(tempDir(), 'plain.toml');
    writeFileSync(
      file,
      [
        'name = "plain"',
        '[[person]]\nname = "dee"\nlane = "codex/luna"\neverywhere = true',
        '[[flow]]\nname = "tidy"',
        '[[flow.step]]\nwho = "dee"\ndoes = "Tidy up."\ngets = ["input"]\n',
      ].join('\n\n'),
    );
    await good(home, home, ['fleet', 'apply', '-f', file]);
    expect((await state(home, home)).agents).toEqual(['person:dee live']);
    expect(await origins(home, 'person.created', 'name', 'dee')).toEqual([undefined]);
    const flows = await origins(home, 'flow.version', 'flow', 'tidy');
    expect(flows.every((from) => from === undefined)).toBe(true);
  });

  it('--name renames a flow and a person, with the start line', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    const flow = await good(home, folder, [
      ...['setups', 'use', 'second-opinion', '--set', 'test=run-the-tests'],
      ...['--name', 'second-opinion=two-eyes'],
    ]);
    expect(flow).toContain(`start it: ${COMMAND} flow start two-eyes `);
    expect(flowFile(home, 'two-eyes')['name']).toBe('two-eyes');
    expect(existsSync(path.join(home, 'flows', 'second-opinion.toml'))).toBe(false);

    const person = await good(home, folder, [
      ...['setups', 'use', 'reviewer', '--name', 'reviewer=critic'],
    ]);
    expect(person).toContain('added person critic');
    expect(person).toContain(`start it: ${COMMAND} assign critic --task`);
    expect((await state(home, folder)).agents).toEqual(['person:critic live']);
    expect(existsSync(path.join(home, 'persons', 'reviewer'))).toBe(false);
    expect(existsSync(path.join(home, 'persons', 'critic'))).toBe(true);
  });

  it('--set keeps quotes, backslashes, line breaks and """ as that text, adding nothing', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    const answer = 'say "hi" \\ there\nsecond = 1\n"""\n[[flow]]\nname = "extra"';
    const make = async (name: string, value: string): Promise<void> => {
      await good(home, folder, [
        ...['setups', 'use', 'second-opinion', '--set', `test=${value}`],
        ...['--name', `second-opinion=${name}`],
      ]);
    };
    await make('plain', 'x');
    await make('hard', answer);
    const hard = flowFile(home, 'hard');
    const expected = flowFile(home, 'plain');
    expected['name'] = 'hard';
    (expected['step'] as FlowStep[]).find((one) => one.id === 'test')!.cmd = answer;
    expect(hard).toEqual(expected);
    expect(readdirSync(path.join(home, 'flows')).filter((one) => one.includes('extra'))).toEqual(
      [],
    );
  });

  it('--model puts the model you name in the slot', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    await good(home, folder, [
      ...['setups', 'use', 'second-opinion', '--set', 'test=run-the-tests'],
      ...['--model', 'writer=codex/terra'],
    ]);
    const who = Object.fromEntries(steps(home, 'second-opinion').map((one) => [one.id, one.who]));
    expect(who['build']).toBe('codex/terra');
    expect(who['review']).toBe('claude-code/haiku');
  });
});

/** Runs a refused call and checks that nothing was made. */
async function refused(
  home: string,
  folder: string,
  argv: string[],
  code: number,
  says: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const before = await state(home, folder);
  const result = await at(home, folder, argv, env);
  expect(result.code, result.stderr).toBe(code);
  for (const one of says) expect(result.stderr).toContain(one);
  expect(await state(home, folder)).toEqual(before);
}

const USE_SECOND = ['setups', 'use', 'second-opinion', '--set', 'test=run-the-tests'];

describe('setups use: refusals change nothing', () => {
  it("a person's name in use", async () => {
    const home = await colony(BOTH, ['reviewer']);
    await refused(home, projectFolder(home, 'app'), ['setups', 'use', 'reviewer'], EXIT.refused, [
      "reviewer isn't made, and nothing was changed",
      'there\'s a person named "reviewer" already',
      'fix: --name reviewer=<name>',
    ]);
  });

  it("a flow's name in use", async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    await good(home, folder, USE_SECOND);
    await refused(home, folder, USE_SECOND, EXIT.refused, [
      "second-opinion isn't made",
      'there\'s a flow named "second-opinion" already',
      'fix: --name second-opinion=<name>',
    ]);
  });

  it('a retired name', async () => {
    const home = await colony(BOTH, ['reviewer']);
    await ok(home, ['retire', 'person', 'reviewer']);
    await refused(home, projectFolder(home, 'app'), ['setups', 'use', 'reviewer'], EXIT.refused, [
      "reviewer isn't made",
      'a retired name is never used again; pick another',
      '--name reviewer=<name>',
    ]);
  });

  it('an open blank, and an answer of only spaces', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    for (const extra of [[], ['--set', 'test=   ']]) {
      await refused(home, folder, ['setups', 'use', 'second-opinion', ...extra], EXIT.refused, [
        "there's no answer for test: Which command runs this project's tests?",
        'fix: --set test="..."',
      ]);
    }
  });

  it('a missing second vendor', async () => {
    const home = await colony(ANTHROPIC);
    await refused(home, gitFolder(home, 'app'), USE_SECOND, EXIT.refused, [
      'needs a second vendor',
      `fix: connect another vendor's agent tool (\`${COMMAND} doctor\`)`,
    ]);
  });

  it('no ready model', async () => {
    const home = await colony([]);
    await refused(home, projectFolder(home, 'app'), ['setups', 'use', 'reviewer'], EXIT.refused, [
      'no cheap model is ready for the reviewer',
      'fix: name a model with --model reviewer=<model>',
    ]);
  });

  it("the colony's own folder, for a setup that uses the project", async () => {
    const home = await colony();
    await refused(home, home, ['setups', 'use', 'reviewer'], EXIT.refused, [
      "needs a project's folder",
      "fix: this is your colony's own folder: go to a project's folder",
    ]);
  });

  it("a call with a run's token", async () => {
    const home = await colony(BOTH, ['ana']);
    const live = await liveRun(home, 'person:ana');
    await refused(
      home,
      projectFolder(home, 'app'),
      ['setups', 'use', 'reviewer'],
      EXIT.refused,
      ["an agent can't use a ready setup", "that is the owner's to decide"],
      live.env,
    );
  });

  it('an unknown setup, slot, blank and part', async () => {
    const home = await colony();
    const folder = gitFolder(home, 'app');
    await refused(home, folder, ['setups', 'use', 'reviewr'], EXIT.usage, [
      'there\'s no setup named "reviewr"',
      'did you mean `reviewer`?',
    ]);
    await refused(
      home,
      folder,
      ['setups', 'use', 'reviewer', '--model', 'boss=codex/luna'],
      EXIT.usage,
      ['there\'s no model slot named "boss"', 'its slots: reviewer'],
    );
    await refused(home, folder, ['setups', 'use', 'reviewer', '--set', 'test=x'], EXIT.usage, [
      'there\'s no blank named "test"',
      'it asks nothing',
    ]);
    await refused(home, folder, ['setups', 'use', 'reviewer', '--name', 'boss=x'], EXIT.usage, [
      'has no part named "boss"',
      'its parts: reviewer',
    ]);
  });
});
