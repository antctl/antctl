// P54 phase 3: what you and your session read. `antctl here` is short, with everything behind
// `--full` (FR-12.22, FR-14.02); an alert is a note, never "needs you" (FR-12.36); a repository that
// can't be fetched reaches the inbox only when something depends on it (FR-11.29); `status` lists
// the ten latest finished goals (FR-12.17); `create person` says who won't remember (FR-14.06).
// Covers FR-17.05.
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { pollHostTriggers } from '../src/daemon/host-triggers.js';
import { checkTriggers } from '../src/doctor/triggers.js';
import { DAEMON_EVENTS } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { ghRunner } from '../src/host-api/github.js';
import { gitEnvOf } from '../src/worktrees/git.js';
import { addGoal, fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { finishedGit, git, makeRepo, withGit } from './p30-helpers.js';

const HOUR = 3_600_000;

/** `antctl here` run in `cwd`. */
async function here(home: string, cwd: string, extra: string[] = []): Promise<string> {
  let stdout = '';
  let stderr = '';
  const code = await main(['here', ...extra, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd,
    homedir: tempDir(),
  });
  expect(code, stderr).toBe(0);
  return stdout;
}

describe('antctl here is short (FR-12.22, FR-14.02)', () => {
  it('counts the finished jobs instead of naming them, in under 4 KB; --full names them', async () => {
    const f = await finishedGit({ title: 'paint the fence', file: 'a.txt' });
    const first = await here(f.home, f.repo);
    expect(first).toMatch(/^1 earlier job here ended/m);
    expect(first).toMatch(/^nothing runs here now$/m);
    expect(Buffer.byteLength(first)).toBeLessThan(4096);
    // Again right after: nothing new, and no job by name.
    const again = await here(f.home, f.repo);
    expect(again).toMatch(/^since you last looked: nothing new$/m);
    expect(again).not.toContain('paint the fence');
    expect(again).toMatch(/^the background helper is off/);
    const full = await here(f.home, f.repo, ['--full']);
    expect(full).toContain('paint the fence');
    expect(full).toContain('## Commands');
    expect(full).toContain('## Abilities');
  });
});

describe('an alert is a note (FR-12.36, FR-12.20)', () => {
  it('never counts as needing you, and inbox clear dismisses it', async () => {
    const home = await fleet(['ana']);
    await withCore(home, (ledger) =>
      ledger.recordDaemon(DAEMON_EVENTS.alert, { why: 'something went wrong' }, 'alert'),
    );
    const status = (await withGit(home, ['status'])).stdout;
    expect(status).not.toMatch(/^waits for you/m);
    expect(status).not.toMatch(/^to decide/m);
    expect(status).toMatch(/^notes: 1 in your inbox/m);
    const inbox = (await withGit(home, ['inbox'])).stdout;
    expect(inbox).toMatch(/^waits for you: nothing$/m);
    expect(inbox).toMatch(/^notes \(nothing waits on you\): 1 item$/m);
    const news = await here(home, tempDir());
    expect(news).toMatch(/^Notes:\n- something went wrong$/m);
    await ok(home, ['inbox', 'clear']);
    expect((await withGit(home, ['inbox'])).stdout).toMatch(/^your inbox is empty$/m);
  });
});

describe('a repository that can’t be fetched (FR-11.29)', () => {
  it('is polled less often also while lanes.toml has a mistake', async () => {
    const home = await fleet([]);
    const { repo } = makeRepo();
    git(repo, ['remote', 'add', 'origin', path.join(tempDir(), 'nowhere.git')]);
    await ok(home, ['project', 'add', 'shop', repo]);
    appendFileSync(path.join(home, 'lanes.toml'), '\n[lanes');
    await withCore(home, async (ledger) => {
      const gitEnv = gitEnvOf({ home, env: process.env, settings: DEFAULT_SETTINGS });
      const deps = {
        ledger,
        home,
        git: gitEnv,
        gh: ghRunner(gitEnv.env),
        settings: DEFAULT_SETTINGS,
        log: () => undefined,
        loader: new PartsLoader({ home }),
      };
      const now = Date.now();
      expect((await pollHostTriggers(deps, now)).failed).toEqual(['repos']);
      expect((await pollHostTriggers(deps, now + 1000)).polled).toEqual([]);
    });
  });

  it('is doctor’s to say while nothing depends on it, then one note once a task is open', async () => {
    const home = await fleet(['ana']);
    const { repo } = makeRepo();
    git(repo, ['remote', 'add', 'origin', path.join(tempDir(), 'nowhere.git')]);
    await ok(home, ['project', 'add', 'shop', repo]);
    const alerts = () =>
      withCore(home, async (ledger) =>
        (await ledger.inbox('you')).filter((item) => item.kind === 'alert'),
      );
    const poll = (now: number) =>
      withCore(home, async (ledger) => {
        const gitEnv = gitEnvOf({ home, env: process.env, settings: DEFAULT_SETTINGS });
        const polled = await pollHostTriggers(
          {
            ledger,
            home,
            git: gitEnv,
            gh: ghRunner(gitEnv.env),
            settings: DEFAULT_SETTINGS,
            log: () => undefined,
            loader: new PartsLoader({ home }),
          },
          now,
        );
        expect(polled.failed).toEqual(['repos']);
        return checkTriggers(ledger);
      });
    const start = Date.now();
    const [finding] = await poll(start);
    expect(finding?.message).toContain('shop');
    expect(await alerts()).toHaveLength(0);
    await ok(home, ['assign', 'ana', '--task', 'a job', '--project', 'shop']);
    await poll(start + 2 * HOUR);
    expect(await alerts()).toHaveLength(1);
    await poll(start + 4 * HOUR);
    expect(await alerts()).toHaveLength(1);
  });
});

describe('status and create person (FR-12.17, FR-14.06)', () => {
  it('lists the ten latest finished goals, newest first, and counts the older ones', async () => {
    const home = await fleet(['ana']);
    for (let i = 1; i <= 12; i++) {
      await ok(home, ['goal', await addGoal(home, [`goal number ${i}.`]), 'cancel']);
    }
    // Goals are behind --all.
    expect(await ok(home, ['status'])).not.toContain('goal number');
    const status = await ok(home, ['status', '--all']);
    const shown = [...status.matchAll(/goal number (\d+)\./g)].map((one) => Number(one[1]));
    expect(shown).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(status).toMatch(/^and 2 older finished/m);
    expect(await ok(home, ['status', '--lanes'])).toContain('goal number 1.');
  });

  it('says that a person without learning remembers nothing, with the whole command', async () => {
    const home = await fleet([]);
    const lane = ['--lane', 'claude-code/haiku'];
    expect(await ok(home, ['create', 'person', 'zed', ...lane, '--ability', 'channels'])).toContain(
      '`antctl person set zed --ability channels --ability learning`',
    );
    expect(
      await ok(home, ['create', 'person', 'kim', ...lane, '--ability', 'learning']),
    ).not.toContain('remembers nothing');
  });
});
