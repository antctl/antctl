// P68 phase 3 (FR-17.59): Suggest flows in the UI. When Work has its button, what the page says at
// each point, "not now" kept for the folder, and the suggestions of a sync no session started going
// to the project's open agent session. No model is called.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Context } from '../src/cli/context.js';
import { spaceOf } from '../src/desk/space.js';
import { projectFolderName } from '../src/parts/adapters/claude-code/index.js';
import { projectSession } from '../src/sessions/route.js';
import { loadSettings } from '../src/settings/settings.js';
import { suggester } from '../src/setup/suggest.js';
import { suggestHere } from '../src/sync/offer.js';
import { setupAnswer } from '../src/sync/sources.js';
import { headerLine } from '../src/ui/model.js';
import { buildTree } from '../src/tree/build.js';
import { listLines } from '../src/ui/setup/draw.js';
import { itemLines } from '../src/ui/setup/pages.js';
import { SUGGEST, type DrawnLine, type SetupSuggest } from '../src/ui/setup/types.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { BIN, tempDir } from './helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const text = (lines: DrawnLine[]): string =>
  lines
    .map((one) =>
      one.line
        .map((seg) => seg.t)
        .join('')
        .trimEnd(),
    )
    .join('\n');

/** A past Claude Code session of `folder`'s, two days old. */
function writeSession(userHome: string, folder: string, id: string): void {
  const dir = path.join(userHome, '.claude', 'projects', projectFolderName(folder));
  mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 2 * 86_400_000);
  const line = (role: 'user' | 'assistant', content: unknown): string =>
    JSON.stringify({
      ...{ type: role, sessionId: id, cwd: folder, timestamp: at.toISOString() },
      message: { role, content },
    });
  const file = path.join(dir, `${id}.jsonl`);
  const answer = [{ type: 'text', text: 'an answer' }];
  writeFileSync(file, `${line('user', 'a question')}\n${line('assistant', answer)}\n`);
  utimesSync(file, at, at);
}

/** A colony, with a ready model unless `ready` is false, a project `web` and a user's home. */
async function setUp(ready = true) {
  const home = await fleet(['ana']);
  if (ready) {
    await withCore(home, (ledger) =>
      ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true, reason: 'a test' }]),
    );
  }
  const web = projectFolder(home, 'web');
  await ok(home, ['project', 'add', 'web', web]);
  const userHome = tempDir();
  const env = { ...process.env, HOME: userHome, USERPROFILE: userHome };
  const ctx = {
    io: { env, cwd: web, homedir: userHome },
    ...{ home: { dir: home }, safe: false, json: false },
    settings: async () => (await loadSettings(home)).settings,
  } as unknown as Context;
  return { home, web, userHome, ctx };
}

describe('the button on Work (P68)', () => {
  it('is there with past sessions and a ready model, until the folder is answered', async () => {
    const { home, web, userHome, ctx } = await setUp();
    const here = (): Promise<boolean> => withCore(home, (ledger) => suggestHere(ctx, ledger, web));
    expect(await here()).toBe(false);
    writeSession(userHome, web, 'past');
    // The count of none is kept for a day.
    await withCore(home, (ledger) => ledger.setCursor(`sync-offer-count|${spaceOf(web)}`, '{}'));
    expect(await here()).toBe(true);
    await ok(home, ['sync', '--folder', web, '--setup-answer', 'no']);
    expect(await here()).toBe(false);
  });

  it('is not there with no model ready', async () => {
    const { home, web, userHome, ctx } = await setUp(false);
    writeSession(userHome, web, 'past');
    expect(await withCore(home, (ledger) => suggestHere(ctx, ledger, web))).toBe(false);
  });

  it('stands before Setup in the header, where its columns say', async () => {
    const home = await fleet([]);
    const tree = await withCore(home, (ledger) => buildTree(ledger, { home, folder: home }));
    for (const width of [90, 140]) {
      const { line, button, suggest } = headerLine(
        tree,
        home,
        new Date(),
        width,
        true,
        undefined,
        true,
        true,
      );
      const drawn = line.map((seg) => seg.t).join('');
      expect(drawn.slice(suggest!.from, suggest!.to)).toBe('[ Suggest flows ]');
      expect(drawn.slice(button!.from, button!.to)).toBe('[ Setup ]');
    }
  });
});

describe('the header after `stop --all`', () => {
  it('says that everything is stopped, and how to go on where there is room', async () => {
    const home = await fleet([]);
    const tree = await withCore(home, (ledger) => buildTree(ledger, { home, folder: home }));
    const drawn = (width: number, daemon: boolean, stopped: boolean): string =>
      headerLine(tree, home, new Date(), width, daemon, undefined, true, false, stopped)
        .line.map((seg) => seg.t)
        .join('');
    expect(drawn(160, true, true)).toContain('⚠ everything is stopped: antctl resume');
    expect(drawn(60, true, true)).toContain('⚠ all stopped');
    expect(drawn(160, true, false)).not.toContain('⚠');
    // Resuming comes first, so it is said before that the helper is off.
    expect(drawn(160, false, true)).toContain('everything is stopped');
    expect(drawn(160, false, false)).toContain('helper off: antctl daemon --detach');
  });
});

describe('its page in Setup (P68)', () => {
  const page = (now: SetupSuggest['now'], more: Partial<SetupSuggest> = {}): string =>
    text(
      itemLines(
        { kind: 'suggest', suggest: { folder: '/web', ...more, now } },
        undefined,
        new Set(),
        90,
      ),
    );
  const ready: SetupSuggest['now'] = {
    ...{ state: 'ready', sessions: 8, commits: 2, tokens: 120_000 },
    models: ['claude-code/haiku'],
  };

  it('is the last row of the list', () => {
    const list = { project: 'web', byItself: [], agents: [], flows: [], jobs: [], others: [] };
    const lines = listLines(list, SUGGEST, new Set(), 38);
    expect(text(lines).trimEnd()).toMatch(/Suggest flows$/);
  });

  it('says what it reads and uses before you start it, and where the suggestions go', () => {
    const shown = page(ready);
    expect(shown).toMatch(/Reads\s+8 past sessions, 2 commits/);
    expect(shown).toMatch(/Uses\s+about .* tokens, mostly on claude-code\/haiku/);
    expect(shown).toContain('your next agent session in this folder');
    expect(shown).toContain('[ Start ]   [ Not now ]');
    expect(page(ready, { session: 'web talk' })).toContain("your session 'web talk'");
  });

  it('keeps Start after "not now", and says why a start failed', () => {
    const shown = page(ready, { answer: 'no', problem: 'the analyzer is busy' });
    expect(shown).toContain('[ Start ]');
    expect(shown).not.toContain('[ Not now ]');
    expect(shown).toContain('You said not now');
    expect(shown).toContain("It couldn't start: the analyzer is busy");
  });

  it('has nothing to start while it looks, asks, or has nothing or no model', () => {
    const states: [SetupSuggest['now'], string][] = [
      [{ state: 'counting' }, 'Counting what there is to read'],
      [{ state: 'starting' }, 'Starting…'],
      [{ state: 'looking', since: new Date().toISOString() }, 'It has been looking since'],
      [{ state: 'asks', session: 'web talk' }, "wait for you in 'web talk'"],
      [{ state: 'nothing' }, 'There is nothing to read here'],
      [{ state: 'no-model' }, 'No model is ready'],
      [{ state: 'failed', why: 'no reason' }, 'no reason'],
    ];
    for (const [now, says] of states) {
      expect(page(now), now.state).toContain(says);
      expect(page(now), now.state).not.toContain('[ Start ]');
    }
  });
});

describe('counting and answering (P68)', () => {
  it('counts in a program of its own, and keeps "not now" for the folder', async () => {
    const { home, web, userHome, ctx } = await setUp();
    writeSession(userHome, web, 'past-one');
    writeSession(userHome, web, 'past-two');
    // The programs it starts are the built antctl's, as when the UI runs from it.
    const [, was] = process.argv;
    process.argv[1] = BIN;
    try {
      await withCore(home, async (ledger) => {
        const suggest = suggester(ctx, ledger, web);
        const next = async (version: number): Promise<void> => {
          const end = Date.now() + 90_000;
          while (suggest.version() === version && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(suggest.version()).toBeGreaterThan(version);
        };
        expect((await suggest.item()).now.state).toBe('counting');
        await next(0);
        expect((await suggest.item()).now).toMatchObject({ state: 'ready', sessions: 2 });
        const before = suggest.version();
        suggest.answer('no');
        await next(before);
        expect(await setupAnswer(ledger, spaceOf(web))).toBe('no');
        const after = await suggest.item();
        expect(after.problem).toBeUndefined();
        expect(after.answer).toBe('no');
        suggest.close();
      });
    } finally {
      process.argv[1] = was!;
    }
  }, 200_000);

  it('`sync --list --json` says whether there is anything and a model for it', async () => {
    const { home, web } = await setUp(false);
    const { code, stdout, stderr } = await cli(home, ['--json', 'sync', '--list', '--folder', web]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ready: false, anything: expect.any(Boolean) });
  });
});

describe('where the suggestions go (P68)', () => {
  it("is the project's agent session last active, never a plain shell", async () => {
    const { home, web } = await setUp();
    await withCore(home, async (ledger) => {
      const start = (key: string, folder: string, tool: string) =>
        ledger.startSession({ key, folder, tool, pid: process.pid });
      await start('shell:1', web, 'shell');
      expect(await projectSession(ledger, web)).toBeUndefined();
      await start('claude:far', projectFolder(home, 'far'), 'claude');
      expect(await projectSession(ledger, web)).toBeUndefined();
      const one = await start('claude:one', web, 'claude');
      expect((await projectSession(ledger, web))?.id).toBe(one.id);
    });
  });
});
