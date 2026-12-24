// The first-run offer (`sync/offer.ts`; FR-15.24, FR-14.13): an agent session in a folder with past
// sessions that was never set up is asked to ask its user whether antctl should learn from them. The
// long text comes on top of `guide` and `here`, the short one at the end of another command; a plain
// shell, a run, an answered or synced folder and a colony that isn't there get neither. The count of
// past sessions is real where it is the point, with a long limit, and seeded elsewhere so that a
// busy computer can't change a result. No model is called.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Context } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { spaceOf } from '../src/desk/space.js';
import { ENV_PREFIX, RUN_TOKEN_ENV } from '../src/name.js';
import { projectFolderName } from '../src/parts/adapters/claude-code/index.js';
import { loadSettings } from '../src/settings/settings.js';
import { offerOnTop } from '../src/sync/offer.js';
import { mostTokens, tokensText } from '../src/sync/sources.js';
import { fleet, liveRun, withCore } from './goal-helpers.js';
import { noStore } from './fake-store.js';
import { BIN, tempDir } from './helpers.js';
import { projectFolder } from './work-helpers.js';

const LONG = 'First time in this project';
const SHORT = "hasn't been set up for this project";
/** Long enough for a real count on a busy computer. */
const PATIENT_MS = 60_000;

/** A colony with a ready lane (unless `ready` is false), a project folder and a user's home. */
async function setUp(ready = true) {
  const home = await fleet(['ana']);
  if (ready) {
    await withCore(home, (ledger) =>
      ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true, reason: 'a test' }]),
    );
  }
  return { home, project: projectFolder(home, 'site'), userHome: tempDir() };
}

/** The environment of a Claude Code session whose history is under `userHome`. */
function agentEnv(userHome: string, session = 'calling-session'): NodeJS.ProcessEnv {
  return {
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: session,
    HOME: userHome,
    USERPROFILE: userHome,
  };
}

/** A past Claude Code session of `folder`'s, two days old. */
function writeSession(userHome: string, folder: string, id: string): void {
  const dir = path.join(userHome, '.claude', 'projects', projectFolderName(folder));
  mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 2 * 86_400_000);
  const line = (role: 'user' | 'assistant', content: unknown): string =>
    JSON.stringify({
      type: role,
      sessionId: id,
      cwd: folder,
      timestamp: at.toISOString(),
      message: { role, content },
    });
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    `${line('user', 'a question')}\n${line('assistant', [{ type: 'text', text: 'an answer' }])}\n`,
  );
  utimesSync(file, at, at);
}

/** Keeps a finished count of two sessions for `folder`, as an earlier call would have. */
async function keepCount(home: string, folder: string): Promise<void> {
  await withCore(home, (ledger) =>
    ledger.setCursor(
      `sync-offer-count|${spaceOf(folder)}`,
      JSON.stringify({ at: Date.now(), tools: [['Claude Code', 2]] }),
    ),
  );
}

/** `antctl <argv>` in this process, run in `cwd` with `env`; it must exit 0, and gives stdout. */
async function call(
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  ...argv: string[]
): Promise<string> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env,
    cwd,
    homedir: tempDir(),
    credentialStore: noStore,
  });
  expect(code, `${argv.join(' ')}: ${stderr}`).toBe(0);
  return stdout;
}

/** The long offer asked for directly, with all the time the count needs. */
function ask(home: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const ctx = {
    io: { env, cwd },
    home: { dir: home },
    safe: false,
    json: false,
    settings: async () => (await loadSettings(home)).settings,
  } as unknown as Context;
  return offerOnTop(ctx, undefined, PATIENT_MS);
}

describe('the long offer (FR-15.24)', () => {
  it('counts the past sessions and says what there is and how to answer', async () => {
    const { home, project, userHome } = await setUp();
    writeSession(userHome, project, 'past-one');
    writeSession(userHome, project, 'past-two');
    const text = await ask(home, project, agentEnv(userHome));
    const tokens = tokensText(mostTokens((await loadSettings(home)).settings));
    expect(text).toContain(LONG);
    expect(text).toContain('2 past sessions (Claude Code)');
    expect(text).toContain(`at most about ${tokens} tokens`);
    expect(text).toContain('antctl sync --setup-answer yes');
    expect(text).toContain('antctl sync --setup-answer no');
    expect(text.endsWith('\n\n')).toBe(true);
  });

  it('comes on top of `guide` and `here`, every time until the folder is answered', async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    const env = agentEnv(userHome);
    for (const command of ['guide', 'here', 'guide', 'here']) {
      const out = await call(home, project, env, command);
      expect(out.startsWith(LONG), `${command}: ${out.slice(0, 200)}`).toBe(true);
      expect(out).toContain('2 past sessions (Claude Code)');
      expect(out).toContain('antctl sync --setup-answer yes');
      expect(out).toContain('antctl sync --setup-answer no');
    }
  });

  it('keeps a finished count for the folder', async () => {
    const { home, project, userHome } = await setUp();
    writeSession(userHome, project, 'past-one');
    expect(await ask(home, project, agentEnv(userHome))).toContain('1 past session (Claude Code)');
    writeSession(userHome, project, 'past-two');
    expect(await ask(home, project, agentEnv(userHome))).toContain('1 past session (Claude Code)');
  });
});

describe('no offer (FR-15.24)', () => {
  /** `guide` and `here` say nothing of it. */
  async function silent(home: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
    for (const command of ['guide', 'here']) {
      expect(await call(home, cwd, env, command), command).not.toContain(LONG);
    }
  }

  it('to a plain shell', async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    await silent(home, project, { HOME: userHome, USERPROFILE: userHome });
    expect(await ask(home, project, agentEnv(userHome))).toContain(LONG);
  });

  it("to a call with a run's token", async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    const run = await liveRun(home, 'person:ana');
    const env = { ...agentEnv(userHome), ...run.env };
    expect(env[RUN_TOKEN_ENV]).toBeDefined();
    expect(await ask(home, project, env)).toBe('');
    await silent(home, project, env);
    expect(await ask(home, project, agentEnv(userHome))).toContain(LONG);
  });

  it('when no lane is ready', async () => {
    const { home, project, userHome } = await setUp(false);
    await keepCount(home, project);
    expect(await ask(home, project, agentEnv(userHome))).toBe('');
    await silent(home, project, agentEnv(userHome));
  });

  it('in a folder with no past session', async () => {
    const { home, project, userHome } = await setUp();
    writeSession(userHome, tempDir(), 'of-another-folder');
    expect(await ask(home, project, agentEnv(userHome))).toBe('');
    await silent(home, project, agentEnv(userHome));
  });

  it('in a folder answered no', async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    await call(home, project, { HOME: userHome }, 'sync', '--setup-answer', 'no');
    expect(await ask(home, project, agentEnv(userHome))).toBe('');
    await silent(home, project, agentEnv(userHome));
  });

  it('in a folder that was synced before', async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    await withCore(home, (ledger) =>
      ledger.append({ type: 'sync.requested', body: { folder: spaceOf(project) } }),
    );
    expect(await ask(home, project, agentEnv(userHome))).toBe('');
    await silent(home, project, agentEnv(userHome));
  });

  it('in `here --json`', async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    const out = await call(home, project, agentEnv(userHome), 'here', '--json');
    expect(() => JSON.parse(out) as unknown).not.toThrow();
    expect(out).not.toContain(LONG);
  });

  it('with no colony yet, and none is made', async () => {
    const userHome = tempDir();
    const project = tempDir();
    writeSession(userHome, project, 'past-one');
    const home = path.join(tempDir(), 'colony');
    expect(await ask(home, project, agentEnv(userHome))).toBe('');
    expect(await call(home, project, agentEnv(userHome), 'guide')).not.toContain(LONG);
    expect(existsSync(home)).toBe(false);
  });
});

describe('the short offer at the end of a command (FR-15.24)', () => {
  /** The built `antctl` as its own process, in `cwd`, called by a Claude Code session. */
  function bin(home: string, cwd: string, userHome: string, session: string, ...argv: string[]) {
    // None of the marks of the run or agent session these tests may themselves be run from.
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !name.startsWith(ENV_PREFIX) &&
          !/^(CLAUDE|CODEX|GEMINI|OPENCODE|CURSOR|AI_AGENT)/i.test(name),
      ),
    );
    const env = { ...clean, ...agentEnv(userHome, session), [`${ENV_PREFIX}HOME`]: home };
    return spawnSync(process.execPath, [BIN, ...argv, '--colony', home], {
      cwd,
      env,
      encoding: 'utf8',
    });
  }

  it('ends a read on stderr, once per session and folder', async () => {
    const { home, project, userHome } = await setUp();
    const other = projectFolder(home, 'other');
    await keepCount(home, project);
    await keepCount(home, other);

    const json = bin(home, project, userHome, 'first', 'status', '--json');
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).not.toContain(SHORT);
    const failing = bin(home, project, userHome, 'first', 'task', 'no-such-task');
    expect(failing.status).not.toBe(0);
    expect(failing.stderr).not.toContain(SHORT);

    const read = bin(home, project, userHome, 'first', 'status');
    expect(read.status, read.stderr).toBe(0);
    expect(read.stderr).toContain(SHORT);
    expect(read.stderr).toContain('2 past sessions (Claude Code)');
    expect(read.stderr).toContain('antctl sync --setup-answer yes');
    expect(read.stderr).toContain('antctl sync --setup-answer no');
    expect(read.stdout).not.toContain(SHORT);

    expect(bin(home, project, userHome, 'first', 'status').stderr).not.toContain(SHORT);
    expect(bin(home, other, userHome, 'first', 'status').stderr).toContain(SHORT);
    expect(bin(home, project, userHome, 'second', 'status').stderr).toContain(SHORT);
  });

  it('is not added to `guide`, which gives the long one itself', async () => {
    const { home, project, userHome } = await setUp();
    await keepCount(home, project);
    const guide = bin(home, project, userHome, 'first', 'guide');
    expect(guide.status, guide.stderr).toBe(0);
    expect(guide.stdout).toContain(LONG);
    expect(guide.stderr).not.toContain(SHORT);
  });
});
