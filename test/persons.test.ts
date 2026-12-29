// P05 phase 3: persons, processes and projects (FR-01.01, FR-01.02, FR-01.07, FR-01.08, FR-01.13,
// FR-14.06, FR-14.07, FR-14.12, FR-15.06, FR-15.19, FR-04.06; ADR-0005): `create person|process`,
// `project add`, the `checks/` kind, and loading each agent as valid or invalid with why.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { coreCaller, localCaller } from '../src/cli/caller.js';
import { scheduleProblem } from '../src/agents/schedule.js';
import { parsePersonToml } from '../src/agents/files.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { LAYOUT_FOLDERS } from '../src/home/layout.js';
import { FILE_CHANGED, REGISTRY_EVENTS, openLedger } from '../src/ledger/ledger.js';
import { COMMAND } from '../src/name.js';
import { writePart } from './part-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: vi.fn(real.spawn),
    execFile: vi.fn(real.execFile),
    spawnSync: vi.fn(real.spawnSync),
    execFileSync: vi.fn(real.execFileSync),
    fork: vi.fn(real.fork),
  };
});

/** Two lanes on two tools, appended to the folder's lanes.toml. */
const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"

[lanes."codex/gpt-6-luna"]
tool = "codex"
model = "gpt-6-luna"
vendor = "openai"
pool = "chatgpt-plan"
tier = "cheap"
`;

/** A set-up folder with lanes, so persons and processes have somewhere to run. */
async function fleet(): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  return home;
}

/** A content folder holding `files` (path → text). */
function content(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

async function statusJson(home: string): Promise<{ agents: Record<string, unknown>[] }> {
  const result = await cli(home, ['status', '--full', '--json']);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { agents: Record<string, unknown>[] };
}

async function agentJson(home: string, name: string) {
  const result = await cli(home, ['status', name, '--json']);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    state: string;
    creator: string;
    problems: { file: string; line?: number; key?: string; why: string }[];
  };
}

describe('the checks/ kind (FR-04.06, FR-15.03)', () => {
  it('is in the layout init creates, and a check part shows in antctl mods', async () => {
    expect(LAYOUT_FOLDERS).toContain('checks');
    const home = await fleet();
    expect(existsSync(path.join(home, 'checks'))).toBe(true);
    writePart(home, 'nothing-new', { kind: 'check', entry: null, extra: '\n[check]' });
    const result = await cli(home, ['mods']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/check\/nothing-new 1\.0\.0\s+your colony\s+adds it/);
  });
});

describe('a schedule (P05 point 0.5)', () => {
  it('is five cron fields', () => {
    for (const good of [
      '0 7 * * 1-5',
      '*/15 * * * *',
      '0 0 1 jan,jul *',
      '30 8 * * mon-fri',
      '0 0 * * 7',
    ]) {
      expect(scheduleProblem(good), good).toBeUndefined();
    }
    expect(scheduleProblem('0 7 * *')).toMatch(/5 fields/);
    expect(scheduleProblem('60 7 * * *')).toMatch(/minute: "60"/);
    expect(scheduleProblem('0 7 * * 5-1')).toMatch(/runs backwards/);
    expect(scheduleProblem('0 7 * * */0')).toMatch(/bad step/);
    expect(scheduleProblem('0 7 32 * *')).toMatch(/day of the month/);
  });
});

describe('antctl project add (FR-15.19, FR-15.06)', () => {
  it('writes the default shape and records who added it', async () => {
    const home = await fleet();
    const repo = tempDir();
    const result = await cli(home, ['project', 'add', 'shop', repo]);
    expect(result.code, result.stderr).toBe(0);
    const dir = path.join(home, 'team', 'projects', 'shop');
    for (const entry of ['project.toml', 'setup.toml', 'rules.md', 'knowledge', 'mods', 'docs']) {
      expect(existsSync(path.join(dir, entry)), entry).toBe(true);
    }
    const projectToml = readFileSync(path.join(dir, 'project.toml'), 'utf8');
    expect(projectToml).toContain(`path = ${JSON.stringify(repo)}`);
    expect(projectToml).not.toContain('allowed_vendors');
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const [row] = await ledger.history({ type: REGISTRY_EVENTS.projectAdded });
      expect(row).toMatchObject({
        actor: 'local',
        body: { name: 'shop', path: repo, creator: 'you' },
      });
      const files = (await ledger.history({ type: FILE_CHANGED })).map(
        (change) => (change.body as { path: string }).path,
      );
      expect(files).toEqual(
        expect.arrayContaining([
          'team/projects/shop/project.toml',
          'team/projects/shop/setup.toml',
          'team/projects/shop/rules.md',
        ]),
      );
    } finally {
      await ledger.close();
    }
    const again = await cli(home, ['project', 'add', 'shop', repo]);
    expect(again.code).toBe(EXIT.refused);
    expect(again.stderr).toMatch(/already/);
    expect((await cli(home, ['project', 'add', 'nope', path.join(repo, 'missing')])).code).toBe(
      EXIT.usage,
    );
  });
});

describe('antctl create person (FR-14.06, FR-01.01, FR-01.02)', () => {
  it('writes every entry of the folder, starts no program, and the person is valid and listed', async () => {
    const home = await fleet();
    expect((await cli(home, ['project', 'add', 'shop', tempDir()])).code).toBe(0);
    const files = content({
      'person.md': '# Ana\n\nReviews code.\n',
      'knowledge/style.md': 'Short.\n',
    });
    const spawned = [spawn, execFile, spawnSync, execFileSync, fork] as unknown as {
      mock: { calls: unknown[] };
    }[];
    const before = spawned.map((fn) => fn.mock.calls.length);
    const result = await cli(home, [
      'create',
      'person',
      'ana',
      '--lane',
      'claude-code/haiku',
      '--fallback',
      'codex/gpt-6-luna',
      '--project',
      'shop',
      '--files',
      files,
    ]);
    expect(result.code, result.stderr).toBe(0);
    // No model call, no modification host, no program of any kind.
    expect(spawned.map((fn) => fn.mock.calls.length)).toEqual(before);
    expect(result.stdout).toMatch(/created person ana \(creator: you\)/);
    expect(result.stdout).toContain('wrote persons/ana/person.toml');
    const dir = path.join(home, 'persons', 'ana');
    for (const entry of [
      'person.md',
      'rules.md',
      'knowledge',
      'memory',
      'procedures',
      'projects/shop/rules.md',
      'projects/shop/knowledge',
      'projects/shop/memory',
      'person.toml',
    ]) {
      expect(existsSync(path.join(dir, entry)), entry).toBe(true);
    }
    expect(readFileSync(path.join(dir, 'person.md'), 'utf8')).toContain('Reviews code.');
    expect(readFileSync(path.join(dir, 'knowledge', 'style.md'), 'utf8')).toBe('Short.\n');
    const settings = parsePersonToml(
      readFileSync(path.join(dir, 'person.toml'), 'utf8'),
      'person.toml',
    );
    expect(settings).toMatchObject({
      default_lane: 'claude-code/haiku',
      fallback_lanes: ['codex/gpt-6-luna'],
      abilities: [],
      grants: { credentials: [], sites: [] },
      limits: {},
    });
    const { agents } = await statusJson(home);
    expect(agents).toEqual([
      expect.objectContaining({
        name: 'ana',
        kind: 'person',
        state: 'ready',
        creator: 'you',
        lanes: ['claude-code/haiku', 'codex/gpt-6-luna'],
        projects: ['shop'],
        problems: [],
      }),
    ]);
    const text = await cli(home, ['status', '--all']);
    expect(text.stdout).toMatch(
      /ana\s+person\s+ready\s+you\s+claude-code\/haiku, codex\/gpt-6-luna/,
    );
    const one = await cli(home, ['status', 'ana']);
    expect(one.stdout).toMatch(/person ana: ready/);
    expect(one.stdout).toMatch(/projects: shop/);
    // Its files are in file history as yours.
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const change = (await ledger.fileChanges('persons/ana/person.toml'))[0];
      expect(change).toMatchObject({ actor: 'local', origin: 'local' });
      const [created] = await ledger.history({ type: REGISTRY_EVENTS.personCreated });
      expect(created?.body).toEqual({ name: 'ana', creator: 'you' });
    } finally {
      await ledger.close();
    }
  });

  it('refuses a name used by a retired person or by a process, and bad options, writing nothing', async () => {
    const home = await fleet();
    const ledger = await openLedger(ledgerFile(home), { caller: localCaller() });
    try {
      await ledger.addAgent('person', 'old');
      await ledger.retireAgent('old');
      await ledger.addAgent('process', 'nightly');
    } finally {
      await ledger.close();
    }
    const lane = ['--lane', 'claude-code/haiku'];
    const retired = await cli(home, ['create', 'person', 'old', ...lane]);
    expect(retired.code).toBe(EXIT.refused);
    expect(retired.stderr).toMatch(/used by the person created .*since retired/);
    const process = await cli(home, ['create', 'person', 'nightly', ...lane]);
    expect(process.code).toBe(EXIT.refused);
    expect(process.stderr).toMatch(/used by the process/);
    expect((await cli(home, ['create', 'person', 'Bad', ...lane])).code).toBe(EXIT.usage);
    const unknownLane = await cli(home, ['create', 'person', 'bo', '--lane', 'x/y']);
    expect(unknownLane.code).toBe(EXIT.usage);
    expect(unknownLane.stderr).toMatch(/no lane "x\/y" in lanes.toml/);
    const typo = await cli(home, ['create', 'person', 'bo', '--lane', 'claude/haiku']);
    expect(typo.stderr).toContain('did you mean `claude-code/haiku`?');
    expect(typo.stderr).not.toContain('create tool');
    const ability = await cli(home, ['create', 'person', 'bo', ...lane, '--ability', 'web']);
    expect(ability.stderr).toMatch(/no ability "web"/);
    const settingsFile = await cli(home, [
      'create',
      'person',
      'bo',
      ...lane,
      '--files',
      content({ 'person.toml': 'default_lane = "codex/gpt-6-luna"\n' }),
    ]);
    expect(settingsFile.code).toBe(EXIT.usage);
    expect(settingsFile.stderr).toMatch(/can't hold person.toml/);
    expect(existsSync(path.join(home, 'persons', 'bo'))).toBe(false);
  });

  it("needs an ability's part, supported by the default lane's adapter (FR-01.03)", async () => {
    const home = await fleet();
    writePart(home, 'review', {
      kind: 'ability',
      entry: null,
      extra: '\n[adapters.claude-code]\nflag = "x"',
    });
    const ok = await cli(home, [
      'create',
      'person',
      'ana',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'review',
    ]);
    expect(ok.code, ok.stderr).toBe(0);
    const other = await cli(home, [
      'create',
      'person',
      'bo',
      '--lane',
      'codex/gpt-6-luna',
      '--ability',
      'review',
    ]);
    expect(other.code).toBe(EXIT.usage);
    expect(other.stderr).toMatch(/says how claude-code turn it on, not codex/);
  });
});

describe('antctl create process (FR-14.07, FR-01.07, FR-01.08, FR-01.13)', () => {
  const flow = (): string => content({ 'process.md': 'Check the inbox every morning.\n' });

  it('writes a ready process, and refuses one that would be invalid', async () => {
    const home = await fleet();
    writePart(home, 'nothing-new', { kind: 'check', entry: null, extra: '\n[check]' });
    const result = await cli(home, [
      'create',
      'process',
      'morning',
      '--report-to',
      'you',
      '--schedule',
      '0 7 * * 1-5',
      '--messages',
      '--tier',
      'cheap',
      '--skip-if',
      'nothing-new',
      '--skip-arg',
      'folder=C:/inbox',
      '--skip-arg',
      'days=2',
      '--files',
      flow(),
    ]);
    expect(result.code, result.stderr).toBe(0);
    const toml = readFileSync(path.join(home, 'processes', 'morning', 'process.toml'), 'utf8');
    expect(toml).toContain('skip_if = { check = "nothing-new", folder = "C:/inbox", days = 2 }');
    expect(await agentJson(home, 'morning')).toMatchObject({
      state: 'ready',
      creator: 'you',
      problems: [],
    });
    const cases: [string[], RegExp][] = [
      [['--report-to', 'nobody', '--messages'], /neither "you" nor a current person/],
      [['--report-to', 'you'], /needs a trigger/],
      [['--report-to', 'you', '--messages', '--skip-if', 'none-such'], /no check "none-such"/],
      [['--report-to', 'you', '--schedule', '0 7 * *'], /--schedule: a schedule has 5 fields/],
      [
        ['--report-to', 'you', '--messages', '--lane', 'claude-code/haiku', '--tier', 'cheap'],
        /not both/,
      ],
      [['--report-to', 'you', '--messages', '--scope', 'shop'], /neither "global" nor a project/],
    ];
    for (const [options, why] of cases) {
      const refused = await cli(home, ['create', 'process', 'p2', ...options, '--files', flow()]);
      expect(refused.code, options.join(' ')).toBe(EXIT.usage);
      expect(refused.stderr).toMatch(why);
    }
    const noFlow = await cli(home, [
      'create',
      'process',
      'p2',
      '--report-to',
      'you',
      '--messages',
      '--files',
      content({ 'process.md': '  \n' }),
    ]);
    expect(noFlow.stderr).toMatch(/needs its flow/);
    expect(existsSync(path.join(home, 'processes', 'p2'))).toBe(false);
  });

  it('lists a process invalid, with why, once its report_to, flow or check is gone', async () => {
    const home = await fleet();
    const check = writePart(home, 'nothing-new', {
      kind: 'check',
      entry: null,
      extra: '\n[check]',
    });
    const make = async (name: string): Promise<void> => {
      const made = await cli(home, [
        'create',
        'process',
        name,
        '--report-to',
        'you',
        '--event',
        'file.changed',
        '--skip-if',
        'nothing-new',
        '--files',
        flow(),
      ]);
      expect(made.code, made.stderr).toBe(0);
    };
    await make('no-report');
    await make('no-flow');
    await make('no-check');
    const tomlOf = (name: string): string => path.join(home, 'processes', name, 'process.toml');
    writeFileSync(
      tomlOf('no-report'),
      readFileSync(tomlOf('no-report'), 'utf8').replace(/^report_to = .*\n/m, ''),
    );
    writeFileSync(path.join(home, 'processes', 'no-flow', 'process.md'), '');
    const { agents } = await statusJson(home);
    expect(agents.map((agent) => [agent.name, agent.state])).toEqual([
      ['no-check', 'ready'],
      ['no-flow', 'invalid'],
      ['no-report', 'invalid'],
    ]);
    expect((await agentJson(home, 'no-report')).problems).toEqual([
      expect.objectContaining({ key: 'report_to', why: expect.stringMatching(/needs report_to/) }),
    ]);
    expect((await agentJson(home, 'no-flow')).problems).toEqual([
      expect.objectContaining({ why: expect.stringMatching(/needs its flow/) }),
    ]);
    // The check goes away: every process naming it can't run.
    rmSync(check, { recursive: true });
    const noCheck = await agentJson(home, 'no-check');
    expect(noCheck.state).toBe('invalid');
    expect(noCheck.problems).toEqual([
      expect.objectContaining({
        key: 'skip_if',
        line: expect.any(Number),
        why: expect.stringMatching(/no check "nothing-new"/),
      }),
    ]);
    const text = await cli(home, ['status', '--all']);
    expect(text.stdout).toMatch(
      /no-report: .*process.toml, key report_to: a process needs report_to/,
    );
    expect((await cli(home, ['status'])).stdout).toMatch(/^! .*\bno-report\b.* can't run:/m);
  });
});

describe('loading person.toml (ADR-0005)', () => {
  it('reads a person.toml saved with a BOM, and reports an unknown key with file, line and key', async () => {
    const home = await fleet();
    for (const name of ['ana', 'bo']) {
      const made = await cli(home, ['create', 'person', name, '--lane', 'claude-code/haiku']);
      expect(made.code, made.stderr).toBe(0);
    }
    const file = (name: string): string => path.join(home, 'persons', name, 'person.toml');
    writeFileSync(
      file('ana'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(file('ana'))]),
    );
    writeFileSync(
      file('bo'),
      readFileSync(file('bo'), 'utf8').replace('abilities = []', 'abilities = []\nmodel = "x"'),
    );
    const ana = await agentJson(home, 'ana');
    expect(ana.state).toBe('ready');
    const bo = await agentJson(home, 'bo');
    expect(bo.problems).toEqual([
      expect.objectContaining({
        file: file('bo'),
        line: 5,
        key: 'model',
        why: "isn't a key of person.toml",
      }),
    ]);
    const text = await cli(home, ['status', 'bo']);
    expect(text.stdout).toMatch(
      /invalid: .*person.toml, line 5, key model: isn't a key of person.toml/,
    );
    // A folder the ledger doesn't know isn't an agent.
    mkdirSync(path.join(home, 'persons', 'stray'));
    expect((await agentJson(home, 'stray')).problems[0]?.why).toMatch(
      new RegExp(`doesn't know this person: make one with \`${COMMAND} create person\``),
    );
  });
});
