// A tool of your own, from `create tool` to a finished flow, and what `check --tool` says when its
// adapter is broken. The tool is test/fixtures/own-tool.mjs ("quill"): no model, no network.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { REQUIRED_FUNCTIONS } from '../src/adapters/contract.js';
import { NO_SESSION } from '../src/adapters/takeover.js';
import { ownerCaller } from '../src/cli/caller.js';
import { ModHost } from '../src/host/client.js';
import { COMMAND } from '../src/name.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import type { StartDeps } from '../src/runs/start.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { core, withCore } from './goal-helpers.js';
import { REPO_DIR, tempDir, withoutAgentTools } from './helpers.js';
import { startFlow } from './p26-helpers.js';
import { drive, type FlowFleet } from './p27-helpers.js';
import { cli, folder } from './work-helpers.js';

const QUILL = path.join(REPO_DIR, 'test', 'fixtures', 'own-tool.mjs');
const LANES = ['quill/quill-small', 'quill/quill-large'] as const;
const SLOW = 90_000;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** An environment with no agent tool to find, and a home folder of its own. */
function cleanEnv(): NodeJS.ProcessEnv {
  const own = tempDir();
  return { ...withoutAgentTools(process.env), HOME: own, USERPROFILE: own, APPDATA: own };
}

/** `text` with `from` replaced, which must be there. */
function edit(text: string, from: string, to: string): string {
  const out = text.replace(from, () => to);
  expect(out, `the written file has no ${from}`).not.toBe(text);
  return out;
}

interface Quill {
  home: string;
  env: NodeJS.ProcessEnv;
  /** The written adapter's folder. */
  dir: string;
  /** The turns the tool got, oldest first. */
  turns(): { args: string[]; prompt: string }[];
}

interface Edits {
  /** `const SESSION = 'chosen'`; false leaves the written `null`. */
  session?: boolean;
  /** `DONT_ASK = []`. */
  neverAsks?: boolean;
  /** The tool is silent this long in each turn. */
  sleepMs?: number;
}

/** `create tool quill`, then its files filled in as an owner would. */
async function quill(options: Edits = {}): Promise<Quill> {
  const home = await folder();
  const env = cleanEnv();
  const data = path.join(tempDir(), 'quill-data');
  const made = await cli(
    home,
    [
      ...['create', 'tool', 'quill', '--model', 'quill-small', '--model', 'quill-large'],
      ...['--dont-ask', '--yolo', '--company', 'quillco'],
    ],
    env,
  );
  expect(made.code, made.stderr).toBe(0);
  const dir = path.join(home, 'adapters', 'quill');
  const file = path.join(dir, 'index.js');
  let code = readFileSync(file, 'utf8');
  code = edit(
    code,
    'return { program: { command: PROGRAM }, commands };',
    `return { program: { command: 'antctl-quill-not-on-path', paths: [${JSON.stringify(QUILL)}] }, commands };`,
  );
  if (options.session !== false) {
    code = edit(code, 'const SESSION = null;', "const SESSION = 'chosen';");
  }
  if (options.neverAsks === true) {
    code = edit(code, 'const DONT_ASK = ["--yolo"];', 'const DONT_ASK = [];');
  }
  const sleep = options.sleepMs === undefined ? '' : `, '--sleep', '${options.sleepMs}'`;
  code = edit(
    code,
    "// e.g. if (session) args.push(resume ? '--resume' : '--session-id', session);",
    `if (session) args.push(resume ? '--resume' : '--session-id', session);
  args.push('--data', ${JSON.stringify(data)}${sleep});`,
  );
  writeFileSync(file, code);
  return {
    home,
    env,
    dir,
    turns() {
      const log = path.join(data, 'turns.jsonl');
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
    },
  };
}

const check = (q: Quill) => cli(q.home, ['check', '--tool', 'quill'], q.env);

/** The printed line of a step, e.g. `failed     functions     missing: detect`. */
const line = (result: string, step: string, text = ''): string =>
  `${result.padEnd(11)}${step.padEnd(14)}${text}`.trimEnd();

const lastLineOf = (text: string): string | undefined => text.trim().split('\n').at(-1);

/** The argument after `flag`. */
const after = (args: string[], flag: string): string | undefined =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

/** What running tasks needs, as the daemon has it. */
async function fleetOf(q: Quill, runs: Partial<Settings['runs']> = {}): Promise<FlowFleet> {
  const ledger: Ledger = await core(q.home);
  const host = new ModHost({ env: { ...q.env } });
  const pipe = await PipeServer.start({ ledger });
  closers.push(async () => {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  });
  const deps = {
    home: q.home,
    homedir: tempDir(),
    env: q.env,
    settings: {
      ...DEFAULT_SETTINGS,
      runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 20_000, ...runs },
    },
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home: q.home }),
    notice: () => undefined,
  } as unknown as StartDeps;
  return { ledger, deps } as FlowFleet;
}

const step = (id: string, lane: string, next?: string): string =>
  [
    '[[step]]',
    `id = "${id}"`,
    `who = "${lane}"`,
    'answers = ["done"]',
    ...(next === undefined ? [] : [`next = { done = "${next}" }`]),
    '',
  ].join('\n');

describe('a tool of your own', () => {
  it(
    'filled in, passes check --tool, with its models in lanes.toml and one session over two turns',
    async () => {
      const q = await quill();
      const result = await check(q);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(lastLineOf(result.stdout)).toBe('quill works: every step passed');
      const lanes = readFileSync(path.join(q.home, 'lanes.toml'), 'utf8');
      for (const lane of LANES) expect(lanes).toContain(`[lanes."${lane}"]`);
      const turns = q.turns();
      expect(turns).toHaveLength(2);
      for (const turn of turns) expect(turn.args).toContain('--yolo');
      const session = after(turns[0]!.args, '--session-id');
      expect(session).toBeTruthy();
      expect(after(turns[1]!.args, '--resume')).toBe(session);
    },
    SLOW,
  );

  it(
    'goes from its folder to a finished flow of two steps, one on each of its models',
    async () => {
      const q = await quill();
      const checked = await check(q);
      expect(checked.code, checked.stdout + checked.stderr).toBe(0);
      const f = await fleetOf(q);
      const source = `${step('a', LANES[0], 'b')}\n${step('b', LANES[1])}`;
      const { run } = await startFlow(f.ledger, source);
      const outcomes = await drive(f, run.id);
      expect(outcomes.map((one) => [one.refused, one.outcome?.why])).toEqual([
        [undefined, undefined],
        [undefined, undefined],
      ]);
      expect(await f.ledger.flowRun(run.id)).toMatchObject({ state: 'ended' });
      const entries = await f.ledger.flowEntries(run.id);
      expect(entries.map((one) => [one.step, one.answer])).toEqual([
        ['a', 'done'],
        ['b', 'done'],
      ]);
      const ran = [];
      for (const entry of entries) {
        ran.push((await f.ledger.runs(entry.task)).map((one) => one.lane));
      }
      expect(ran).toEqual([[LANES[0]], [LANES[1]]]);
      expect(
        q
          .turns()
          .slice(2)
          .map((turn) => after(turn.args, '--model')),
      ).toEqual(['quill-small', 'quill-large']);
    },
    SLOW,
  );

  it.each(REQUIRED_FUNCTIONS)(
    'without %s, check --tool says it is missing and doctor never shows it ready',
    async (name) => {
      const q = await quill();
      const file = path.join(q.dir, 'index.js');
      writeFileSync(
        file,
        edit(readFileSync(file, 'utf8'), `export function ${name}(`, `function gone_${name}(`),
      );
      const result = await check(q);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain(line('failed', 'functions', `missing: ${name}`));
      expect(q.turns()).toEqual([]);
      const doctor = await cli(q.home, ['doctor'], q.env);
      const said = doctor.stdout + doctor.stderr;
      expect(said).toMatch(new RegExp(`quill adapter [^\\n]*lacks ${name}\\b`));
      expect(said).not.toMatch(/Quill[^\n]*(: ready|found, login not checked)/);
    },
    SLOW,
  );

  it(
    'with no "don\'t ask" flag passes the check, which says it never asks',
    async () => {
      const q = await quill({ neverAsks: true });
      const result = await check(q);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(
        line(
          'ok',
          "don't ask",
          'none in its adapter: fine for a tool that never asks; any other may ask',
        ),
      );
      for (const turn of q.turns()) expect(turn.args).not.toContain('--yolo');
    },
    SLOW,
  );

  it.each([true, false])(
    'silent past the start limit, with prints_at_end = %s',
    async (printsAtEnd) => {
      const q = await quill({ sleepMs: 6_000 });
      const manifest = path.join(q.dir, 'adapter.toml');
      const written = readFileSync(manifest, 'utf8');
      expect(written).toContain('\nprints_at_end = true\n');
      if (!printsAtEnd) writeFileSync(manifest, edit(written, '\nprints_at_end = true\n', '\n'));
      // Adds its lanes: the check itself has the real start limit of 60 s.
      const checked = await check(q);
      expect(checked.code, checked.stdout + checked.stderr).toBe(0);
      const f = await fleetOf(q, { startTimeoutMs: 3_000 });
      const { run } = await startFlow(f.ledger, step('a', LANES[0]));
      const [first] = await drive(f, run.id, 1);
      if (printsAtEnd) {
        expect(first?.outcome?.why).toBeUndefined();
        expect(first?.outcome?.reason).toBe('report');
      } else {
        expect(first?.outcome?.why).toContain('the tool printed nothing within 3 s');
        expect(first?.outcome?.why).toContain('prints_at_end = true');
      }
    },
    SLOW,
  );

  it('its parseTurn reads a failed turn whose long last line is not valid JSON', async () => {
    const q = await quill();
    const adapter = (await import(pathToFileURL(path.join(q.dir, 'index.js')).href)) as {
      parseTurn(output: object): { failure?: { kind: string; message: string } };
    };
    const failed = (stderr: string) =>
      adapter.parseTurn({ stdout: '', stderr, code: 1, signal: null, timedOut: false }).failure;
    const prefix = 'the turn failed (exit code 1): ';
    const broken = `{"type":"error","message":"bad \\x escape ${'y'.repeat(400)}"}`;
    const read = failed(`${broken}\n`);
    expect(read?.kind).toBe('other');
    expect(read?.message).toBe(`${prefix}${broken.slice(0, 300)}...`);
    const valid = `{"type":"error","message":"the model refused","detail":"${'z'.repeat(400)}"}`;
    expect(failed(`${valid}\n`)).toEqual({ kind: 'other', message: `${prefix}the model refused` });
  });

  it.each([false, true])(
    'a permissionFlags that throws fails the check at "don\'t ask" (flags of yours: %s)',
    async (yours) => {
      const q = await quill();
      const file = path.join(q.dir, 'index.js');
      writeFileSync(
        file,
        edit(
          readFileSync(file, 'utf8'),
          'return [...DONT_ASK];',
          "throw new Error('no flags today');",
        ),
      );
      if (yours) {
        await withCore(q.home, (ledger) =>
          ledger.as(ownerCaller('me')).setToolFlags('quill', ['--mine']),
        );
      }
      const result = await check(q);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toMatch(/^failed {5}don't ask {5}.*no flags today/m);
      expect(lastLineOf(result.stdout)).toBe("quill doesn't work yet: don't ask failed");
      expect(q.turns()).toEqual([]);
    },
    SLOW,
  );

  it(
    'with no way to go on in a session, fails the second turn and says why',
    async () => {
      const q = await quill({ session: false });
      const result = await check(q);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain(line('failed', 'second turn', NO_SESSION));
      expect(q.turns()).toHaveLength(1);
    },
    SLOW,
  );

  it(
    'with both models paused, check --tool starts no turn and names lane resume',
    async () => {
      const q = await quill();
      const first = await check(q);
      expect(first.code, first.stdout + first.stderr).toBe(0);
      for (const lane of LANES) {
        const paused = await cli(q.home, ['lane', 'pause', lane], q.env);
        expect(paused.code, paused.stderr).toBe(0);
      }
      const turns = q.turns().length;
      const result = await check(q);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toMatch(/^not tried {2}first turn /m);
      for (const lane of LANES) expect(result.stdout).toContain(`${COMMAND} lane resume ${lane}`);
      expect(q.turns()).toHaveLength(turns);
    },
    SLOW,
  );
});
