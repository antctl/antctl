// P08 phase 2: turning abilities on (FR-04.03, FR-08.16, FR-03.03, FR-05.10; ADR-0017, ADR-0018;
// P08 points 0.4 and 0.5): each adapter's `abilityConfig` in its tool's format, a run's needs
// resolved, filled and checked at its start, a lane whose adapter lacks a need never picked, the
// tool's own web tools off unless `web-search` is given, and a run with web writing `external`.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parse as parseToml } from 'smol-toml';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveNeeds } from '../src/abilities/needs.js';
import { prepareNeeds, runNeeds, type PreparedNeeds } from '../src/abilities/turn-on.js';
import { abilityProblem } from '../src/agents/load.js';
import { toolFindings } from '../src/cli/doctor.js';
import {
  AbilityConfigSchema,
  TurnCommandSchema,
  type RunNeeds,
  type RunSpec,
} from '../src/adapters/contract.js';
import { ModHost } from '../src/host/client.js';
import type { LanesFile } from '../src/lanes/lanes-file.js';
import { pickLane, type PickFacts } from '../src/lanes/pick.js';
import { FILE_CHANGED, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { declareKeys } from '../src/limits/keys.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { PipeServer } from '../src/pipe/server.js';
import { runDirs } from '../src/runs/folder.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { CredentialValues } from '../src/credentials/values.js';
import { addFakeTool } from './fake-adapter.js';
import { FakeStore } from './fake-store.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { manifestText } from './part-helpers.js';
import { folder } from './work-helpers.js';

const ECHO = path.join(REPO_DIR, 'test', 'fixtures', 'echo-mcp.mjs');

afterEach(() => declareKeys([]));

const RUN: RunSpec = {
  run: 'r1',
  task: '01930000-0000-7000-8000-000000000001',
  kind: 'task',
  lane: 'tool/model',
  model: 'model-x',
  dir: 'C:\\fleet\\runs\\t1',
  cwd: 'C:\\fleet\\runs\\t1\\work',
  context: 'C:\\fleet\\runs\\t1\\context.md',
  contextText: 'context\n',
  prompt: 'do it',
  uuid: '3f2b8c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
  turn: 1,
  platform: 'win32',
};

/** One tool server, the fixture's, as a run's needs carry it once filled. */
const ECHO_SERVER = {
  name: 'echo-test',
  command: 'C:\\node\\node.exe',
  args: [ECHO, '--limit', '7'],
  env: { ECHO_MODE: 'plain' },
};

const needs = (web: boolean, servers = [ECHO_SERVER]): RunNeeds => ({
  servers,
  web,
  browser: false,
  adapters: {},
});

/** The file `path` a turn writes, parsed as JSON. */
function fileOf(command: { files?: { path: string; content: string }[] }, at: string): unknown {
  const file = command.files?.find((one) => one.path === at);
  return file ? JSON.parse(file.content) : undefined;
}

describe("each adapter's config for a run's needs (FR-04.03, ADR-0017)", () => {
  it('Claude Code: exactly the run’s servers in mcp.json, and its web tools denied unless web', () => {
    for (const command of [
      claude.startCommand({ ...RUN, needs: needs(false) }),
      claude.resumeCommand({ ...RUN, needs: needs(false) }, 's1', 'next'),
    ]) {
      v.parse(TurnCommandSchema, command);
      expect(fileOf(command, 'claude/mcp.json')).toEqual({
        mcpServers: {
          'echo-test': {
            type: 'stdio',
            command: 'C:\\node\\node.exe',
            args: [ECHO, '--limit', '7'],
            env: { ECHO_MODE: 'plain' },
          },
        },
      });
      expect(command.args.join(' ')).toContain('--disallowed-tools WebSearch,WebFetch');
      expect(command.args).toContain('--strict-mcp-config');
    }
    const web = claude.startCommand({ ...RUN, needs: needs(true, []) });
    expect(fileOf(web, 'claude/mcp.json')).toEqual({ mcpServers: {} });
    expect(web.args).not.toContain('--disallowed-tools');
    // No needs at all: no server, and the web tools off.
    const none = claude.startCommand(RUN);
    expect(fileOf(none, 'claude/mcp.json')).toEqual({ mcpServers: {} });
    expect(none.args).toContain('--disallowed-tools');
    const open = claude.interactiveCommand(
      { ...RUN, needs: needs(false) },
      { session: 's1', contextFile: RUN.context },
    );
    expect('args' in open && open.args).toContain('WebSearch,WebFetch');
  });

  it('Codex: -c mcp_servers overrides that parse as TOML, before the prompt, and web search disabled unless web', () => {
    const start = codex.startCommand({ ...RUN, needs: needs(false) });
    v.parse(TurnCommandSchema, start);
    expect(start.args.at(-1)).toBe('-');
    const overrides = start.args.filter((_, i) => start.args[i - 1] === '-c');
    const parsed = parseToml(overrides.join('\n'));
    expect(parsed).toMatchObject({
      web_search: 'disabled',
      mcp_servers: {
        'echo-test': {
          command: 'C:\\node\\node.exe',
          args: [ECHO, '--limit', '7'],
          env: { ECHO_MODE: 'plain' },
        },
      },
    });
    const live = codex.resumeCommand({ ...RUN, needs: needs(true, []) }, 's1', 'next');
    expect(live.args).toContain('web_search="live"');
    expect(live.args.join(' ')).not.toContain('mcp_servers');
    expect(codex.startCommand(RUN).args).toContain('web_search="disabled"');
  });

  it('OpenCode: the servers under mcp in its config file, with its instructions, and web denied unless web', () => {
    const start = opencode.startCommand({ ...RUN, needs: needs(false) });
    expect(fileOf(start, 'opencode/opencode.json')).toEqual({
      instructions: [RUN.context],
      mcp: {
        'echo-test': {
          type: 'local',
          command: ['C:\\node\\node.exe', ECHO, '--limit', '7'],
          environment: { ECHO_MODE: 'plain' },
          enabled: true,
        },
      },
      permission: { webfetch: 'deny', websearch: 'deny' },
    });
    const web = opencode.resumeCommand({ ...RUN, needs: needs(true, []) }, 's1', 'next');
    expect(fileOf(web, 'opencode/opencode.json')).toEqual({ instructions: [RUN.context], mcp: {} });
  });

  it("Antigravity: mcpServers in the task home's config, and no switch for its web tools", () => {
    const start = antigravity.startCommand({ ...RUN, needs: needs(false) });
    expect(fileOf(start, 'home/.gemini/config/mcp_config.json')).toEqual({
      mcpServers: {
        'echo-test': {
          command: 'C:\\node\\node.exe',
          args: [ECHO, '--limit', '7'],
          env: { ECHO_MODE: 'plain' },
        },
      },
    });
    expect(antigravity.startCommand({ ...RUN, needs: needs(true) }).args).toEqual(start.args);
  });

  it('answers within the contract through the modification host', async () => {
    const host = new ModHost({ env: { ...process.env } });
    try {
      const adapters = await new PartsLoader({ home: tempDir() }).effective('adapter');
      for (const resolution of adapters.values()) {
        const config = v.parse(
          AbilityConfigSchema,
          await host.call(resolution.part, 'abilityConfig', [needs(false)]),
        );
        expect(JSON.stringify(config), resolution.name).toContain('echo-test');
      }
      // Antigravity's manifest says its web tools stay on.
      expect(
        (adapters.get('antigravity')!.part.manifest.sections.adapter as Record<string, unknown>)
          .skips_web_tools,
      ).toBe(false);
    } finally {
      await host.stop();
    }
  });
});

/** Writes an ability into `home`'s folder. */
function ability(home: string, name: string, extra: string): void {
  const dir = path.join(home, 'abilities', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'ability.toml'),
    manifestText(name, { kind: 'ability', entry: null, extra }),
  );
  writeFileSync(path.join(dir, 'ability.md'), `# ${name}\n`);
}

const ECHO_ABILITY = `
[needs]
programs = ["node"]
required_credentials = ["echo-key"]

[needs.server]
command = ["\${node}", "${ECHO.replaceAll('\\', '\\\\')}", "--limit", "\${limit.word}", "\${limit.missing}", "--dir=\${task_folder}"]
env = { APP = "\${app}" }

[limits.word]
type = "number"
default = 3
help = "the number echo answers with"

[limits.missing]
type = "list"
help = "a list nobody sets"
`;

describe("a run's needs at its start (P08 point 0.4)", () => {
  it('fills the placeholders, a limit set taking the place of its default, and leaves out an empty one', async () => {
    const home = await folder();
    addFakeTool(home);
    ability(home, 'echo-test', ECHO_ABILITY);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report', '--ability', 'echo-test']);
    const ledger = await core(home);
    try {
      const deps = { ledger, loader: new PartsLoader({ home }), env: process.env };
      const refused = await prepareNeeds(deps, { agent: 'person:ana', abilities: ['echo-test'] });
      expect(refused).toEqual({
        refused: expect.stringMatching(
          /need the credential echo-key, which ana doesn't hold \(`antctl grant ana credential echo-key`\)/,
        ),
      });
      await ok(home, ['grant', 'ana', 'credential', 'echo-key']);
      const defaults = (await prepareNeeds(deps, {
        agent: 'person:ana',
        abilities: ['echo-test'],
      })) as {
        prepared: PreparedNeeds;
      };
      expect(defaults.prepared.limits).toEqual({ 'echo-test.word': '3' });
      await ok(home, ['limit', 'set', 'ana', 'echo-test.word', '42']);
      const { prepared } = (await prepareNeeds(deps, {
        agent: 'person:ana',
        abilities: ['echo-test'],
      })) as { prepared: PreparedNeeds };
      expect(prepared.limits).toEqual({ 'echo-test.word': '42' });
      const filled = runNeeds(prepared, {
        node: 'N',
        app: 'A',
        task_folder: 'T',
        browser_profile: 'B',
      });
      expect(filled.servers).toEqual([
        {
          name: 'echo-test',
          command: 'N',
          args: [ECHO, '--limit', '42', '--dir=T'],
          env: { APP: 'A' },
        },
      ]);
      // A bare lane holds only the credentials its assignment names.
      expect(
        await prepareNeeds(deps, {
          agent: 'bare',
          abilities: ['echo-test'],
          credentials: ['echo-key'],
        }),
      ).toMatchObject({ prepared: { limits: { 'echo-test.word': '3' } } });
    } finally {
      await ledger.close();
    }
  });

  it('refuses a program that isn’t on the PATH, naming it', async () => {
    const home = await folder();
    ability(home, 'needs-tool', '[needs]\nprograms = ["antctl-no-such-program"]');
    const ledger = await core(home);
    try {
      expect(
        await prepareNeeds(
          { ledger, loader: new PartsLoader({ home }), env: process.env },
          { agent: 'bare', abilities: ['needs-tool'] },
        ),
      ).toEqual({
        refused: expect.stringMatching(
          /need the program antctl-no-such-program, which isn't found on the PATH/,
        ),
      });
    } finally {
      await ledger.close();
    }
  });
});

describe('a lane whose adapter lacks a need is never picked (FR-08.16)', () => {
  it('skips it, saying what it lacks, and takes a lane that has it', async () => {
    const home = await folder();
    ability(home, 'surf', '[needs]\nbrowser = true');
    const parts = await new PartsLoader({ home }).effective('ability');
    const lanes = {
      lanes: {
        'a/x': { tool: 'a', model: 'x', vendor: 'va', pool: 'pa', tier: 'cheap', efforts: [] },
        'b/y': { tool: 'b', model: 'y', vendor: 'vb', pool: 'pb', tier: 'cheap', efforts: [] },
      },
      pools: {},
    } as unknown as LanesFile;
    const supports = new Map([
      ['a', ['program', 'tool-server']],
      ['b', ['program', 'browser']],
    ]);
    expect(abilityProblem(parts, 'surf', lanes, 'a/x', supports)).toBe(
      'ability "surf" needs browser, which a\'s adapter can\'t turn on (model a/x)',
    );
    expect(abilityProblem(parts, 'surf', lanes, 'b/y', supports)).toBeUndefined();
    const ready = { state: 'ready' } as never;
    const facts: PickFacts = {
      lanes,
      states: new Map([
        ['a/x', ready],
        ['b/y', ready],
      ]),
      pools: new Map(),
      windows: new Map(),
      supports,
    };
    const picked = pickLane(facts, {
      lane: 'a/x',
      effort: 'medium',
      low: false,
      fallbacks: ['b/y'],
      assignee: [],
      assigner: [],
      project: [],
      abilities: ['surf'],
      abilityParts: parts,
    });
    expect(picked.lane).toBe('b/y');
    // Its needs, resolved, have the kind the adapter lacks.
    expect('needs' in resolveNeeds(parts, ['surf'])).toBe(true);
  });
});

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
};

const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  }
});

/** A folder with the fake tool, a goal and a serving harness. */
async function served(): Promise<{ home: string; goal: string; deps: StartDeps; ledger: Ledger }> {
  const home = await folder();
  addFakeTool(home);
  const goal = await addGoal(home, ['ship it']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  return { home, goal, deps, ledger };
}

describe("a task run's abilities turned on through its adapter (FR-04.03)", () => {
  it('writes the filled needs into the task folder, and refuses a start whose program is missing', async () => {
    const f = await served();
    ability(f.home, 'echo-test', ECHO_ABILITY);
    ability(f.home, 'needs-tool', '[needs]\nprograms = ["antctl-no-such-program"]');
    await ok(f.home, [
      'create',
      'person',
      'ana',
      '--lane',
      'fake/report',
      '--ability',
      'echo-test',
    ]);
    await ok(f.home, ['grant', 'ana', 'credential', 'echo-key']);
    await ok(f.home, ['limit', 'set', 'ana', 'echo-test.word', '9']);
    // A held credential needs its value (P08 phase 4): a fake store holds it.
    f.deps.credentials = new CredentialValues(
      FakeStore.holding({ 'echo-key': 'echo-key-value' }),
      f.ledger,
      f.home,
      {},
    );
    const id = await assign(f.home, [
      'ana',
      '--goal',
      f.goal,
      '--lane',
      'fake/report',
      '--task',
      'go',
      '--done-when',
      'done',
    ]);
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.outcome?.reason, result.refused).toBe('report');
    // What the adapter got, and wrote into the task folder (gone with the final task).
    const written = result.outcome!.spec.needs!;
    expect(written).toMatchObject({
      web: false,
      servers: [
        {
          name: 'echo-test',
          command: process.execPath,
          args: [ECHO, '--limit', '9', `--dir=${runDirs(f.home, id).dir}`],
        },
      ],
    });
    expect(result.run.external).toBe(false);

    await ok(f.home, [
      'create',
      'person',
      'bo',
      '--lane',
      'fake/report',
      '--ability',
      'needs-tool',
    ]);
    const other = await assign(f.home, [
      'bo',
      '--goal',
      f.goal,
      '--lane',
      'fake/report',
      '--task',
      'go',
      '--done-when',
      'done',
    ]);
    const refused = await startTask(f.deps, { task: (await f.ledger.task(other))! });
    expect(refused.refused).toMatch(
      /the program antctl-no-such-program, which isn't found on the PATH/,
    );
    expect(refused.run.endReason).toBe('refused');
    expect((await f.ledger.task(other))?.state).toBe('awaiting-assigner');
  });

  it("refuses a start on a lane whose adapter can't turn a need on", async () => {
    const f = await served();
    ability(f.home, 'surf', '[needs]\nbrowser = true');
    await ok(f.home, ['create', 'person', 'cy', '--lane', 'fake/report', '--ability', 'surf']);
    const id = await assign(f.home, [
      'cy',
      '--goal',
      f.goal,
      '--lane',
      'fake/report',
      '--task',
      'go',
      '--done-when',
      'done',
    ]);
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.refused).toMatch(
      /its abilities need browser, which fake's adapter can't turn on/,
    );
  });

  it('a run with web-search writes `external`: its lesson and its report (FR-05.10, ADR-0018)', async () => {
    const f = await served();
    await ok(f.home, [
      'create',
      'person',
      'ana',
      '--lane',
      'fake/report',
      '--ability',
      'web-search',
    ]);
    const id = await assign(f.home, [
      'ana',
      '--goal',
      f.goal,
      '--lane',
      'fake/memory',
      '--task',
      'learn',
      '--done-when',
      'done',
    ]);
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(result.run.external).toBe(true);
    // What the adapter got, and wrote into the task folder (gone with the final task).
    const written = result.outcome!.spec.needs!;
    expect(written).toMatchObject({ web: true, servers: [] });
    const lesson = (await f.ledger.history({ type: FILE_CHANGED })).find(
      (row) => (row.body as { path?: string }).path === 'persons/ana/memory/bare.md',
    );
    expect(lesson?.origin).toBe('external');
    const [report] = await f.ledger.history({ type: WORK_EVENTS.report });
    expect(report?.origin).toBe('external');
    // A run without it writes `agent`.
    const plain = await assign(f.home, [
      'ana',
      '--goal',
      f.goal,
      '--lane',
      'fake/report',
      '--task',
      'x',
      '--done-when',
      'done',
    ]);
    await ok(f.home, ['create', 'person', 'bo', '--lane', 'fake/report']);
    const bo = await assign(f.home, [
      'bo',
      '--goal',
      f.goal,
      '--lane',
      'fake/report',
      '--task',
      'x',
      '--done-when',
      'done',
    ]);
    const boRun = await startTask(f.deps, { task: (await f.ledger.task(bo))! });
    expect(boRun.run.external).toBe(false);
    const boReport = (await f.ledger.history({ type: WORK_EVENTS.report })).find(
      (row) => (row.body as { run?: string }).run === boRun.run.id,
    );
    expect(boReport?.origin).toBe('agent');
    expect(plain).toBeDefined();
  });
});

describe('the fixture tool server (P08 point 0.17)', () => {
  it('answers initialize, lists echo, and echoes with its limit', async () => {
    const child = spawn(process.execPath, [ECHO, '--limit', '42'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: child.stdout });
    const replies: Record<string, unknown>[] = [];
    const next = (): Promise<Record<string, unknown>> =>
      new Promise((resolve) =>
        lines.once('line', (line) => resolve(JSON.parse(line) as Record<string, unknown>)),
      );
    const call = async (
      id: number,
      method: string,
      params: unknown,
    ): Promise<Record<string, unknown>> => {
      const reply = next();
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return reply;
    };
    try {
      replies.push(await call(1, 'initialize', { protocolVersion: '2025-06-18' }));
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      );
      replies.push(await call(2, 'tools/list', {}));
      replies.push(await call(3, 'tools/call', { name: 'echo', arguments: { text: 'hello' } }));
      expect(replies[0]).toMatchObject({ result: { serverInfo: { name: 'echo-mcp' } } });
      expect(replies[1]).toMatchObject({ result: { tools: [{ name: 'echo' }] } });
      expect(replies[2]).toMatchObject({
        result: { content: [{ type: 'text', text: 'echo: hello (limit=42)' }] },
      });
    } finally {
      child.stdin.end();
      child.kill();
    }
  });
});

describe('doctor names what each adapter turns on (FR-08.16, P08 point 0.4)', () => {
  it('lists the kinds, and warns about web tools that stay on', () => {
    const findings = toolFindings([
      {
        tool: 'antigravity',
        label: 'Antigravity CLI',
        source: 'built-in',
        status: 'ready',
        version: '1.5.27',
        models: [{ model: 'm', vendor: 'v', tier: 'mid', strengths: [], pool: 'p' }],
        pools: [],
        ms: 1,
        supports: ['program', 'tool-server', 'browser', 'credential', 'web'],
        webAlwaysOn: true,
      },
    ]);
    expect(findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([
        'Antigravity CLI can turn on: program, tool-server, browser, credential, web',
        expect.stringMatching(
          /^Antigravity CLI's own web tools can't be turned off: every run on its lanes counts as having read outside content/,
        ),
      ]),
    );
  });
});
