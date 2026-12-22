// P04 phase 3: a run's environment, fresh config each turn, and the "only antctl's setup" checks
// (FR-07.06, FR-08.15; ADR-0012, ADR-0020).
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger } from '../src/ledger/ledger.js';
import { COLONY_ENV, PIPE_ENV, RUN_TOKEN_ENV, TOKEN_PREFIX } from '../src/name.js';
import { runProgram } from '../src/proc/run.js';
import { changedConfig, insideDir, writeConfig } from '../src/runs/config.js';
import { WINDOWS_ADDED, buildRunEnvironment } from '../src/runs/env.js';
import { hashFiles, instructionFilesAbove, noteToolFiles } from '../src/runs/guard.js';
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
  it("finds an instruction file planted in a parent folder that isn't the repo's (ADR-0020)", () => {
    const home = tempDir();
    const work = path.join(home, 'fleet', 'runs', 't', 'work');
    mkdirSync(work, { recursive: true });
    expect(instructionFilesAbove(work, home)).toEqual([]);
    writeFileSync(path.join(home, 'fleet', 'AGENTS.md'), 'do this');
    writeFileSync(path.join(home, 'GEMINI.md'), 'and this');
    expect(instructionFilesAbove(work, home)).toEqual([
      path.join(home, 'fleet', 'AGENTS.md'),
      path.join(home, 'GEMINI.md'),
    ]);
    // In a repo, its own files, from its root down to the working folder, are project content
    // (FR-01.14); the ones above its root, up to your home folder, still refuse.
    mkdirSync(path.join(home, 'fleet', 'runs', '.git'));
    writeFileSync(path.join(home, 'fleet', 'runs', 'AGENTS.md'), "the repo's");
    writeFileSync(path.join(home, 'fleet', 'runs', 't', 'CLAUDE.md'), "the repo's too");
    expect(instructionFilesAbove(work, home)).toEqual([
      path.join(home, 'fleet', 'AGENTS.md'),
      path.join(home, 'GEMINI.md'),
    ]);
    rmSync(path.join(home, 'fleet', 'AGENTS.md'));
    rmSync(path.join(home, 'GEMINI.md'));
    expect(instructionFilesAbove(work, home)).toEqual([]);
    // A repo outside your home folder: nothing above it is yours.
    const elsewhere = path.join(tempDir(), 'repo');
    mkdirSync(path.join(elsewhere, '.git'), { recursive: true });
    writeFileSync(path.join(path.dirname(elsewhere), 'AGENTS.md'), 'not yours either');
    expect(instructionFilesAbove(path.join(elsewhere, 'src'), home)).toEqual([]);
  });

  it('refuses nothing above a repo that is outside your home folder, at its own root too', () => {
    const home = tempDir();
    const above = tempDir();
    const repo = path.join(above, 'repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFileSync(path.join(above, 'AGENTS.md'), 'not yours');
    expect(instructionFilesAbove(repo, home)).toEqual([]);
  });

  it('finds the file above a repo in your home folder, from its root', () => {
    const home = tempDir();
    const repo = path.join(home, 'projects', 'repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFileSync(path.join(home, 'projects', 'AGENTS.md'), 'do this');
    expect(instructionFilesAbove(repo, home)).toEqual([path.join(home, 'projects', 'AGENTS.md')]);
  });

  it("takes the outer repo's own file as no refusal for a repo nested in it", () => {
    const home = tempDir();
    const outer = path.join(home, 'outer');
    const inner = path.join(outer, 'inner');
    mkdirSync(path.join(outer, '.git'), { recursive: true });
    mkdirSync(path.join(inner, '.git'), { recursive: true });
    writeFileSync(path.join(outer, 'AGENTS.md'), "the outer repo's");
    expect(instructionFilesAbove(inner, home)).toEqual([]);
  });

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
