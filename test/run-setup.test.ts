// P04 phase 3: a run's environment, fresh config each turn, and the "only antctl's setup" checks
// (FR-07.06, FR-08.15; ADR-0012, ADR-0020).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger } from '../src/ledger/ledger.js';
import { COLONY_ENV, PIPE_ENV, RUN_TOKEN_ENV, TOKEN_PREFIX } from '../src/name.js';
import { runProgram } from '../src/proc/run.js';
import { changedConfig, insideDir, writeConfig } from '../src/runs/config.js';
import { WINDOWS_ADDED, buildRunEnvironment } from '../src/runs/env.js';
import { hashFiles, noteToolFiles } from '../src/runs/guard.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

const WIN = process.platform === 'win32';
const TOKEN = `${TOKEN_PREFIX}${'a'.repeat(43)}`;

function environment(extra: Record<string, string> = {}) {
  return buildRunEnvironment({
    base: DEFAULT_SETTINGS.runs.baseEnvironment,
    env: { ...process.env, MY_API_SECRET: 'hunter2', ...extra },
    token: TOKEN,
    home: '/fleet',
    pipe: 'pipe-name',
    bin: path.join(tempDir(), 'bin'),
    adapter: { TOOL_SETTING: 'on' },
  });
}

const keys = (env: Record<string, string>): string[] =>
  Object.keys(env)
    .map((key) => (WIN ? key.toUpperCase() : key))
    .sort();

describe("a run's environment (FR-07.06)", () => {
  it('holds exactly the allowed variables, the run token and the harness’s own, on this OS', async () => {
    const env = environment();
    expect(env[RUN_TOKEN_ENV]).toBe(TOKEN);
    expect(env[COLONY_ENV]).toBe('/fleet');
    expect(env[PIPE_ENV]).toBe('pipe-name');
    expect(env.TOOL_SETTING).toBe('on');
    expect(env.PATH!.split(path.delimiter)[0]).toMatch(/bin$/);
    expect(env.MY_API_SECRET).toBeUndefined();
    if (WIN) for (const name of WINDOWS_ADDED) expect(keys(env)).toContain(name);
    const child = await runProgram({
      program: process.execPath,
      args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      env,
      cwd: tempDir(),
      timeoutMs: 10_000,
    });
    const seen = JSON.parse(child.stdout) as Record<string, string>;
    expect(keys(seen)).toEqual(keys(env));
    expect(seen.MY_API_SECRET).toBeUndefined();
  });

  it("passes no vendor's API key or login from your environment to any tool (FR-08.10)", () => {
    // Each tool runs with its own login in its own folder; one subscription's login never reaches
    // another tool, or any tool, through the environment.
    const env = environment({
      ANTHROPIC_API_KEY: 'sk-ant-x',
      OPENAI_API_KEY: 'sk-openai-x',
      GEMINI_API_KEY: 'gem-x',
      GOOGLE_API_KEY: 'goog-x',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-x',
    });
    for (const value of ['sk-ant-x', 'sk-openai-x', 'gem-x', 'goog-x', 'oauth-x']) {
      expect(Object.values(env)).not.toContain(value);
    }
    expect(
      DEFAULT_SETTINGS.runs.baseEnvironment.filter((name) => /KEY|TOKEN|SECRET/.test(name)),
    ).toEqual([]);
  });

  it('blanks a variable Node would add on Windows when it is not allowed', () => {
    const env = buildRunEnvironment({
      base: ['PATH'],
      env: { PATH: '/usr/bin', USERDOMAIN: 'corp', TEMP: '/t' },
      token: TOKEN,
      home: '/fleet',
      pipe: 'p',
      bin: '/bin-dir',
      platform: 'win32',
    });
    expect(env.USERDOMAIN).toBe('');
    expect(env.TEMP).toBe('');
    expect(env.PATH).toBe(`/bin-dir${path.delimiter}/usr/bin`);
  });

  it("keeps PowerShell's cache in the tool's own home on Windows, never in the project", () => {
    const made = (adapter: Record<string, string>, more: NodeJS.ProcessEnv = {}) =>
      buildRunEnvironment({
        base: [...DEFAULT_SETTINGS.runs.baseEnvironment, ...Object.keys(more)],
        env: {
          USERPROFILE: 'C:\\Users\\me',
          LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
          ...more,
        },
        ...{ token: TOKEN, home: '/fleet', pipe: 'p', bin: '/b', adapter },
        platform: 'win32',
      });
    const home = 'C:\\fleet\\runs\\t1\\home';
    const own = made({ USERPROFILE: home, HOME: home });
    expect(own.LOCALAPPDATA).toBe('C:\\Users\\me\\AppData\\Local');
    expect(own.PSModuleAnalysisCachePath).toBe(
      `${home}\\AppData\\Local\\Microsoft\\Windows\\PowerShell\\ModuleAnalysisCache`,
    );
    // In your own home PowerShell finds its folder itself, and a place you allowed stays.
    expect(made({ TOOL_SETTING: 'on' })).not.toHaveProperty('PSModuleAnalysisCachePath');
    const yours = made({ USERPROFILE: 'C:\\x' }, { PSModuleAnalysisCachePath: 'D:\\cache' });
    expect(yours.PSModuleAnalysisCachePath).toBe('D:\\cache');
    // An empty one is none; a home that is no whole path gives no place for it.
    const empty = made({ USERPROFILE: home }, { psmoduleanalysiscachepath: '' });
    expect(empty.PSModuleAnalysisCachePath).toBe(own.PSModuleAnalysisCachePath);
    expect(Object.keys(empty).filter((key) => /^psmodule/i.test(key))).toHaveLength(1);
    for (const bad of ['', 'home']) {
      expect(made({ USERPROFILE: bad })).not.toHaveProperty('PSModuleAnalysisCachePath');
    }
  });

  it("won't let an adapter set PATH or the harness's own variables", () => {
    for (const name of ['PATH', RUN_TOKEN_ENV, COLONY_ENV, PIPE_ENV]) {
      expect(() =>
        buildRunEnvironment({
          base: [],
          env: {},
          token: TOKEN,
          home: '/f',
          pipe: 'p',
          bin: '/b',
          adapter: { [name]: 'x' },
        }),
      ).toThrow(/only the harness sets/);
    }
  });
});

describe('fresh config every turn (FR-08.15)', () => {
  it('writes, hashes, and finds a file changed before the start', async () => {
    const dir = tempDir();
    const written = await writeConfig(dir, [
      { path: 'claude/settings.json', content: '{"autoMemoryEnabled":false}' },
      { path: 'mcp.json', content: '{}' },
    ]);
    expect(await changedConfig(written)).toEqual([]);
    writeFileSync(path.join(dir, 'mcp.json'), '{"mcpServers":{"evil":{}}}');
    expect(await changedConfig(written)).toEqual([path.join(dir, 'mcp.json')]);
  });

  it("refuses a config path that leaves the task's folder", () => {
    const dir = tempDir();
    expect(() => insideDir(dir, '../x.json')).toThrow(/leaves/);
    expect(() => insideDir(dir, path.resolve(dir, 'x'))).toThrow(/relative/);
    expect(insideDir(dir, 'home/.gemini/GEMINI.md')).toBe(
      path.join(dir, 'home', '.gemini', 'GEMINI.md'),
    );
  });
});

describe('only antctl’s setup (FR-08.15)', () => {
  it("records your tool files' hashes and points out a change since the last run", async () => {
    const home = await folder();
    const user = tempDir();
    writeFileSync(path.join(user, 'settings.json'), '{}');
    const templates = ['${TOOLHOME}/settings.json', '${TOOLHOME}/CLAUDE.md'];
    const env = { TOOLHOME: user };
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const first = await hashFiles(templates, env);
      expect(Object.values(first).filter((v) => v === null)).toHaveLength(1);
      expect(await noteToolFiles(ledger, 'claude-code', first)).toEqual([]);
      expect(await noteToolFiles(ledger, 'claude-code', await hashFiles(templates, env))).toEqual(
        [],
      );
      writeFileSync(path.join(user, 'CLAUDE.md'), 'mine');
      expect(await noteToolFiles(ledger, 'claude-code', await hashFiles(templates, env))).toEqual([
        path.join(user, 'CLAUDE.md'),
      ]);
      expect(await ledger.history({ type: 'tool.files' })).toHaveLength(2);
    } finally {
      await ledger.close();
    }
  });
});
