// `antctl sync` and what it reads (FR-14.13, FR-14.14, FR-14.16, FR-14.17), the first-run question
// (FR-15.24), each tool's history source (FR-08.26) and `antctl person` (FR-14.18).
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionMessage } from '../src/adapters/contract.js';
import { ModHost } from '../src/host/client.js';
import { PartsLoader } from '../src/mods/loader.js';
import { projectFolderName } from '../src/parts/adapters/claude-code/index.js';
import {
  acceptedIndexes,
  applyDiff,
  inProject,
  makingOrder,
  parseProposals,
  projectOfFolder,
} from '../src/sync/proposals.js';
import { conversationOf } from '../src/sync/sources.js';
import { adapterParts, findToolHistory } from '../src/tool-history/history.js';
import { parseSince, windowStart } from '../src/tool-history/window.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli } from './work-helpers.js';

const DAY = 86_400_000;

/** A fleet with the first lane ready, so a sync has a lane to read on. */
async function readyFleet(): Promise<string> {
  const home = await fleet(['ana']);
  await withCore(home, (ledger) =>
    ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true, reason: 'a test' }]),
  );
  return home;
}

/** A Claude Code transcript of `folder`'s, as the tool keeps it: one JSON line per message. */
function writeSession(
  userHome: string,
  folder: string,
  id: string,
  ageDays: number,
  turns = 1,
): string {
  const dir = path.join(userHome, '.claude', 'projects', projectFolderName(folder));
  mkdirSync(dir, { recursive: true });
  const at = Date.now() - ageDays * DAY;
  const lines: string[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const stamp = new Date(at + turn * 1000).toISOString();
    lines.push(
      JSON.stringify({
        type: 'user',
        sessionId: id,
        cwd: folder,
        timestamp: stamp,
        message: { role: 'user', content: `question ${turn} of ${id}` },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: id,
        cwd: folder,
        timestamp: stamp,
        message: {
          role: 'assistant',
          model: 'claude-sonnet',
          content: [{ type: 'text', text: `answer ${turn}` }],
        },
      }),
    );
  }
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  utimesSync(file, new Date(at), new Date(at));
  return file;
}

/** `antctl <argv>` with `userHome` as the home folder the tools' history is looked for under. */
function run(home: string, userHome: string, ...argv: string[]) {
  return cli(home, argv, { HOME: userHome, USERPROFILE: userHome });
}

describe('antctl sync (FR-14.13)', () => {
  it('with nothing new says so and starts no run', async () => {
    const home = await fleet(['ana']);
    const result = await run(home, tempDir(), 'sync');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('nothing new to read since the last sync; nothing started');
    const runs = JSON.parse(await ok(home, ['ledger', 'list', 'runs', '--json'])) as {
      runs: unknown[];
    };
    expect(runs.runs).toHaveLength(0);
  });

  it('lists what is new with the estimate and starts nothing until you agree', async () => {
    const home = await readyFleet();
    const userHome = tempDir();
    writeSession(userHome, home, 's-recent', 2);
    const listed = await run(home, userHome, 'sync', '--list');
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toMatch(/Claude Code: 1 new session/);
    expect(listed.stdout).toContain('estimate:');
    // No terminal and no --yes: it asks, so it starts nothing.
    const asked = await run(home, userHome, 'sync');
    expect(asked.code).toBe(2);
    expect(asked.stderr).toContain('sync asks before it starts');
    const runs = JSON.parse(await ok(home, ['ledger', 'list', 'runs', '--json'])) as {
      runs: unknown[];
    };
    expect(runs.runs).toHaveLength(0);
  });

  it("is named in the main session's start-up context, with its hint", async () => {
    const home = await fleet(['ana']);
    const text = await ok(home, ['here', '--full']);
    expect(text).toMatch(/`antctl sync[^`]*`/);
    expect(text).toContain('hint');
  });
});

describe('what a sync reads (FR-14.14, FR-08.26)', () => {
  it("a folder's first sync reads no session older than 90 days", async () => {
    const home = await fleet(['ana']);
    const userHome = tempDir();
    writeSession(userHome, home, 's-new', 3);
    writeSession(userHome, home, 's-old', 120);
    const listed = await run(home, userHome, '--json', 'sync', '--list');
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain('s-new');
    expect(listed.stdout).not.toContain('s-old');
    // The window: 90 days back for a first sync, the cursor after, `--since` reaching further back.
    const now = Date.parse('2030-01-01T00:00:00Z');
    expect(windowStart({ firstDays: 90, now }).getTime()).toBe(now - 90 * DAY);
    const cursor = '2029-12-20T00:00:00Z';
    expect(windowStart({ cursor, firstDays: 90, now }).toISOString()).toBe(
      '2029-12-20T00:00:00.000Z',
    );
    expect(parseSince('14d', now)?.getTime()).toBe(now - 14 * DAY);
    expect(
      windowStart({ cursor, since: parseSince('14d', now)!, firstDays: 90, now }).getTime(),
    ).toBe(now - 14 * DAY);
  });

  it('reads only your messages and the final reply to each, never tool calls or their output', () => {
    const at = (text: string, role: SessionMessage['role']): SessionMessage =>
      ({ role, text }) as SessionMessage;
    const kept = conversationOf([
      at('first question', 'user'),
      at('thinking out loud', 'agent'),
      at('the final reply', 'agent'),
      at('second question', 'user'),
    ]);
    expect(kept.map((one) => one.text)).toEqual([
      'first question',
      'the final reply',
      'second question',
    ]);
  });

  it("finds one folder's sessions through the adapter and none of another's, leaving the files as they were (FR-08.26)", async () => {
    const home = await fleet(['ana']);
    const userHome = tempDir();
    const other = tempDir();
    const mine = writeSession(userHome, home, 's-mine', 1, 2);
    writeSession(userHome, other, 's-other', 1);
    const before = { text: readFileSync(mine, 'utf8'), mtime: statSync(mine).mtimeMs };
    const host = new ModHost({ env: { ...process.env } });
    try {
      const loader = new PartsLoader({ home });
      const parts = await adapterParts(loader);
      const part = parts.find(([name]) => name === 'claude-code')![1];
      const history = await findToolHistory('claude-code', part, {
        host,
        env: { ...process.env, HOME: userHome, USERPROFILE: userHome },
        folder: home,
      });
      expect(history.state).toBe('found');
      expect(history.sessions.map((one) => one.id)).toEqual(['s-mine']);
      expect(history.sessions[0]).toMatchObject({ tool: 'claude-code' });
    } finally {
      await host.stop();
    }
    expect(readFileSync(mine, 'utf8')).toBe(before.text);
    expect(statSync(mine).mtimeMs).toBe(before.mtime);
  });
});

describe('the proposals (FR-14.16, FR-14.17)', () => {
  const proposals = parseProposals([
    { kind: 'person', title: 'reviewer', from: ['s1'], argv: ['create', 'person', 'reviewer'] },
    { kind: 'project', title: 'site', from: ['s1'], argv: ['project', 'add', 'site', '.'] },
    { kind: 'process', title: 'nightly', from: ['s2'], argv: ['create', 'process', 'nightly'] },
  ]);

  it('are accepted all, none or by number, and made project first, then persons and processes', () => {
    expect(acceptedIndexes('all', 3)).toEqual([0, 1, 2]);
    expect(acceptedIndexes('none', 3)).toEqual([]);
    expect(acceptedIndexes('3, 1', 3)).toEqual([0, 2]);
    expect(() => acceptedIndexes('9', 3)).toThrow(/isn't one of the proposals/);
    expect(makingOrder(proposals, [0, 1, 2])).toEqual([1, 0, 2]);
  });

  it("make nothing of their own, and a diff that no longer fits its file isn't applied", () => {
    expect(
      parseProposals([{ kind: 'diff', title: 'x', from: ['s'], file: 'a.md', diff: '@@' }]),
    ).toHaveLength(1);
    expect(() =>
      parseProposals([{ kind: 'person', title: 'x', from: ['s'], argv: ['report'] }]),
    ).toThrow();
    const diff = '@@ -1,2 +1,2 @@\n one\n-two\n+three\n';
    expect(applyDiff('one\ntwo\n', diff)).toBe('one\nthree\n');
    expect(applyDiff('one\nedited\n', diff)).toBeUndefined();
  });

  it("put a proposed person in the folder's project", () => {
    const projects = [
      { name: 'site', path: '/work/site' },
      { name: 'docs', path: '/work/site/docs' },
    ];
    expect(projectOfFolder(projects, '/work/site/docs/api')).toBe('docs');
    expect(projectOfFolder(projects, '/elsewhere')).toBeUndefined();
    expect(inProject(['create', 'person', 'reviewer'], 'site')).toEqual([
      'create',
      'person',
      'reviewer',
      '--project',
      'site',
    ]);
    expect(inProject(['create', 'process', 'nightly'], 'site')).toEqual([
      'create',
      'process',
      'nightly',
    ]);
  });
});

describe('antctl person (FR-14.18)', () => {
  it('hires a person into a project and takes it out, records who, and keeps its one project', async () => {
    const home = await fleet([]);
    await ok(home, ['project', 'add', 'site', tempDir()]);
    await ok(home, ['project', 'add', 'shop', tempDir()]);
    await ok(home, [
      'create',
      'person',
      'coder',
      '--lane',
      'claude-code/haiku',
      '--project',
      'shop',
    ]);
    expect(await ok(home, ['person', 'add-project', 'coder', 'site'])).toContain(
      'coder works in shop, site',
    );
    expect(await ok(home, ['person', 'remove-project', 'coder', 'site'])).toContain(
      'coder works in shop',
    );
    expect(await ok(home, ['person', 'everywhere', 'coder', 'on'])).toContain('every project');
    expect(await ok(home, ['person', 'everywhere', 'coder', 'off'])).toContain(
      'only in its projects',
    );
    // A person always works somewhere.
    const only = await cli(home, ['person', 'remove-project', 'coder', 'shop']);
    expect(only.code).toBe(3);
    expect(only.stderr).toContain("shop is coder's only project");
    // Each change is a change of its own in file history, by you.
    const files = await withCore(home, (ledger) => ledger.fileChanges('persons/coder/person.toml'));
    expect(files.length).toBeGreaterThan(1);
    expect(files.at(-1)).toMatchObject({ actor: 'local' });
  });
});

describe('the first-run answer (FR-15.24)', () => {
  const answers = (home: string) =>
    withCore(home, async (ledger) =>
      (await ledger.history({ type: 'folder.setup_asked' })).map(
        (row) => (row.body as { answer: string }).answer,
      ),
    );
  const noRuns = async (home: string): Promise<void> => {
    const runs = JSON.parse(await ok(home, ['ledger', 'list', 'runs', '--json'])) as {
      runs: unknown[];
    };
    expect(runs.runs).toHaveLength(0);
  };

  it('records a no once and a yes with nothing new to read, also after a no, starting no run', async () => {
    const home = await readyFleet();
    const userHome = tempDir();
    const no = await run(home, userHome, 'sync', '--setup-answer', 'no');
    expect(no.code, no.stderr).toBe(0);
    expect(no.stdout).toContain('recorded: not now');
    expect(await answers(home)).toEqual(['no']);
    await noRuns(home);

    const again = await run(home, userHome, 'sync', '--setup-answer', 'no');
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("this folder's question was answered already (no)");
    expect(await answers(home)).toEqual(['no']);

    const yes = await run(home, userHome, 'sync', '--setup-answer', 'yes');
    expect(yes.code, yes.stderr).toBe(0);
    expect(yes.stdout).toContain('nothing new to read since the last sync; nothing started');
    expect(await answers(home)).toEqual(['no', 'yes']);
    await noRuns(home);
  });

  it('records a yes that is the first answer', async () => {
    const home = await readyFleet();
    const yes = await run(home, tempDir(), 'sync', '--setup-answer', 'yes');
    expect(yes.code, yes.stderr).toBe(0);
    expect(yes.stdout).toContain('nothing started');
    expect(await answers(home)).toEqual(['yes']);
    await noRuns(home);
  });
});
