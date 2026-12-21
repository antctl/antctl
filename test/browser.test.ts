// P08 phase 11: the browser ability and computer use (FR-05.06–FR-05.09, ADR-0016 points 1, 2 and
// 6; P08 point 0.15): the `browser` server is Playwright MCP run by this Node on the pinned
// executable, `--isolated` for an agent granted no site, `--allowed-origins` from `allowed_sites`,
// in every adapter's config; `computer-use` brings `browser` with its capabilities; the pinned
// Chromium build is installed the first time it's needed; no vendor browser is turned on. The
// tests use a fake pinned browser whose "Playwright MCP" is the fixture tool server: nothing here
// downloads or opens a browser.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveNeeds } from '../src/abilities/needs.js';
import { runNeeds, type PreparedNeeds } from '../src/abilities/turn-on.js';
import type { RunNeeds, RunSpec } from '../src/adapters/contract.js';
import { readyBrowser, type BrowserTool, type PinnedBrowser } from '../src/browser/pinned.js';
import { allowedOrigins, browserServer } from '../src/browser/server.js';
import { checkBrowser } from '../src/doctor/browser.js';
import { ModHost } from '../src/host/client.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { PipeServer } from '../src/pipe/server.js';
import { runDirs } from '../src/runs/folder.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { ECHO, fakeBrowserTool, fakePinned } from './browser-helpers.js';
import { folder } from './work-helpers.js';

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

const PLACES = {
  node: 'C:\\node\\node.exe',
  app: 'C:\\app',
  task_folder: 'C:\\fleet\\runs\\t1',
  browser_profile: 'C:\\fleet\\browser\\_tmp\\t1',
};

/** A run's needs with the browser, as `runNeeds` fills them. */
function browserNeeds(sites: string[], allowedSites?: string[], caps: string[] = []): RunNeeds {
  const pinned: PinnedBrowser = {
    mcp: 'C:\\app\\node_modules\\@playwright\\mcp\\cli.js',
    executable: 'C:\\pw\\chromium-1228\\chrome-win64\\chrome.exe',
    core: 'C:\\app\\node_modules\\playwright-core',
    versions: { mcp: '1', core: '1' },
  };
  const prepared: PreparedNeeds = {
    needs: { ...resolvedNoNeeds(), browser: true, browserCaps: caps },
    limits: {},
    browser: { browser: pinned, sites, ...(allowedSites ? { allowedSites } : {}), caps },
  };
  return runNeeds(prepared, PLACES);
}

function resolvedNoNeeds() {
  return {
    abilities: ['browser'],
    servers: [],
    programs: [],
    browser: false,
    browserCaps: [] as string[],
    web: false,
    credentials: [],
    requiredCredentials: [],
    adapters: {},
  };
}

const ISOLATED = [
  'C:\\app\\node_modules\\@playwright\\mcp\\cli.js',
  '--executable-path',
  'C:\\pw\\chromium-1228\\chrome-win64\\chrome.exe',
  '--headless',
  '--isolated',
  '--output-dir',
  path.join('C:\\fleet\\runs\\t1', 'browser'),
];

function fileOf(command: { files?: { path: string; content: string }[] }, at: string): unknown {
  const file = command.files?.find((one) => one.path === at);
  return file ? JSON.parse(file.content) : undefined;
}

describe('the browser server in each adapter (FR-05.06, FR-05.07, ADR-0016 point 2)', () => {
  it('is Playwright MCP run by this Node on the pinned executable, --isolated with no site granted', () => {
    const needs = browserNeeds([]);
    expect(needs.servers).toEqual([
      { name: 'browser', command: 'C:\\node\\node.exe', args: ISOLATED, env: {} },
    ]);
    const server = { command: 'C:\\node\\node.exe', args: ISOLATED, env: {} };
    const claudeStart = claude.startCommand({ ...RUN, needs });
    expect(fileOf(claudeStart, 'claude/mcp.json')).toEqual({
      mcpServers: { browser: { type: 'stdio', ...server } },
    });
    // No vendor's own browser (FR-05.09): Claude in Chrome is off on every turn.
    expect(claudeStart.args).toContain('--no-chrome');
    expect(claude.startCommand(RUN).args).toContain('--no-chrome');
    const open = claude.interactiveCommand(
      { ...RUN, needs },
      { session: 's1', contextFile: RUN.context },
    );
    expect('args' in open && open.args).toContain('--no-chrome');
    const codexStart = codex.startCommand({ ...RUN, needs });
    expect(codexStart.args.join('\n')).toContain(`mcp_servers.browser.command=`);
    expect(codexStart.args.join('\n')).toContain('--isolated');
    expect(
      fileOf(opencode.startCommand({ ...RUN, needs }), 'opencode/opencode.json'),
    ).toMatchObject({
      mcp: {
        browser: { type: 'local', command: ['C:\\node\\node.exe', ...ISOLATED], enabled: true },
      },
    });
    expect(
      fileOf(antigravity.startCommand({ ...RUN, needs }), 'home/.gemini/config/mcp_config.json'),
    ).toEqual({ mcpServers: { browser: server } });
  });

  it("a granted agent's run uses the task's copy, and allowed_sites become the allowed origins", () => {
    const [server] = browserNeeds(['example.com'], ['example.com', 'shop.test']).servers;
    expect(server!.args).toEqual([
      'C:\\app\\node_modules\\@playwright\\mcp\\cli.js',
      '--executable-path',
      'C:\\pw\\chromium-1228\\chrome-win64\\chrome.exe',
      '--headless',
      '--user-data-dir',
      'C:\\fleet\\browser\\_tmp\\t1',
      '--allowed-origins',
      allowedOrigins(['example.com', 'shop.test']),
      '--output-dir',
      path.join('C:\\fleet\\runs\\t1', 'browser'),
    ]);
    expect(allowedOrigins(['example.com'])).toBe(
      'https://example.com;https://*.example.com;http://example.com',
    );
    // With no profile to use, a granted agent still gets the clean browser, never another's.
    expect(
      browserServer(
        { browser: fakePinned(), sites: ['example.com'], caps: [] },
        { node: 'n', task_folder: 't' },
      ).args,
    ).toContain('--isolated');
  });

  it('computer-use brings browser with it and turns on its capabilities (FR-05.08)', async () => {
    const abilities = await new PartsLoader({ home: tempDir() }).effective('ability');
    const resolved = resolveNeeds(abilities, ['computer-use']);
    expect('needs' in resolved && resolved.needs).toMatchObject({
      abilities: ['computer-use', 'browser'],
      browser: true,
      browserCaps: ['vision', 'pdf'],
      servers: [],
    });
    const [server] = browserNeeds([], undefined, ['vision', 'pdf']).servers;
    expect(server!.args.slice(-2)).toEqual(['--caps', 'vision,pdf']);
    // Both ship with their full texts, which say what the browser is and where it stops.
    const browser = await new PartsLoader({ home: tempDir() }).resolve('ability', 'browser');
    expect(browser?.part.manifest.sections.needs).toEqual({ browser: true });
  });
});

describe('the pinned browser (ADR-0016 point 2)', () => {
  it('installs its Chromium build the first time it is needed, with a notice, and only then', async () => {
    const pinned = fakePinned(tempDir(), false);
    const tool = fakeBrowserTool(pinned);
    const notices: string[] = [];
    expect(await readyBrowser(tool, (line) => notices.push(line))).toEqual({ browser: pinned });
    expect(tool.installs).toBe(1);
    expect(notices.join()).toMatch(/installing the browser playwright-core 0.0.0-test pins/);
    expect(existsSync(pinned.executable)).toBe(true);
    await readyBrowser(tool, (line) => notices.push(line));
    expect(tool.installs).toBe(1);
    const missing = await readyBrowser(
      {
        find: async () => ({ missing: "@playwright/mcp isn't installed", fix: 'reinstall' }),
        install: async () => {},
      },
      () => {},
    );
    expect(missing).toEqual({
      problem: "the browser can't start: @playwright/mcp isn't installed (reinstall)",
    });
  });
});

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

async function served(tool: BrowserTool): Promise<{
  home: string;
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
}> {
  const home = await folder();
  addFakeTool(home, { browser: true });
  const goal = await addGoal(home, ['surf']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push(
    { close: () => ledger.close() },
    { close: () => host.stop() },
    { close: () => pipe.stop() },
  );
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: DEFAULT_SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
    browser: tool,
  };
  return { home, goal, deps, ledger };
}

describe("a browser task's start (FR-05.06, FR-05.07, FR-05.10)", () => {
  it("turns the server on through the adapter, clean with no site, and the run's writing is external", async () => {
    const pinned = fakePinned();
    const f = await served(fakeBrowserTool(pinned));
    await ok(f.home, ['create', 'person', 'ana', '--lane', 'fake/report', '--ability', 'browser']);
    await ok(f.home, ['limit', 'set', 'ana', 'allowed_sites', 'example.com']);
    const id = await assign(f.home, [
      'ana',
      '--goal',
      f.goal,
      '--task',
      'look',
      '--done-when',
      'done',
    ]);
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.outcome?.reason, result.refused).toBe('report');
    const [server] = result.outcome!.spec.needs!.servers;
    expect(server).toEqual({
      name: 'browser',
      command: process.execPath,
      args: [
        ECHO,
        '--executable-path',
        pinned.executable,
        '--headless',
        '--isolated',
        '--allowed-origins',
        allowedOrigins(['example.com']),
        '--output-dir',
        path.join(runDirs(f.home, id).dir, 'browser'),
      ],
      env: {},
    });
    expect(result.run.external).toBe(true);
  });

  it('refuses the start, naming why, when the browser is missing', async () => {
    const f = await served({
      find: async () => ({
        missing: "@playwright/mcp isn't installed with antctl",
        fix: 'reinstall antctl',
      }),
      install: async () => {},
    });
    await ok(f.home, [
      'create',
      'person',
      'bo',
      '--lane',
      'fake/report',
      '--ability',
      'computer-use',
    ]);
    const id = await assign(f.home, [
      'bo',
      '--goal',
      f.goal,
      '--task',
      'look',
      '--done-when',
      'done',
    ]);
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.refused).toMatch(/the browser can't start: @playwright\/mcp isn't installed/);
    expect(result.run.endReason).toBe('refused');
  });
});

describe("doctor's browser line (FR-15.12, ADR-0016 point 2)", () => {
  it('reports the packages missing, the Chromium build missing with the fix, and the shared OS user', async () => {
    const missing = await checkBrowser({
      find: async () => ({
        missing: "@playwright/mcp isn't installed with antctl",
        fix: 'reinstall',
      }),
      install: async () => {},
    });
    expect(missing).toEqual([
      expect.objectContaining({ check: 'browser', level: 'warning', fix: 'reinstall' }),
    ]);
    const notYet = await checkBrowser(fakeBrowserTool(fakePinned(tempDir(), false)));
    expect(notYet[0]).toMatchObject({
      level: 'note',
      fix: expect.stringMatching(/the first time/),
    });
    const ready = await checkBrowser(fakeBrowserTool(fakePinned()));
    expect(ready.map((one) => one.level)).toEqual(['ok', 'note']);
    expect(ready[1]!.message).toMatch(/agents run as your OS user/);
  });
});
