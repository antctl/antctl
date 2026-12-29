// The folders agent sessions ran antctl in, as `helpers --all` and `status` find them (DESIGN A8;
// FR-12.17): from the sessions the ledger holds.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { spaceOf } from '../src/desk/space.js';
import { projectFolderName } from '../src/parts/adapters/claude-code/index.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { projectFolder } from './work-helpers.js';

/** Starts the modification host and reads the tools' folders, on a busy computer too. */
const PATIENT_MS = 60_000;

/** A session of `folder` under `userHome` with one helper that ended just now. */
function writeHelper(userHome: string, folder: string, id: string, said: string): void {
  const dir = path.join(userHome, '.claude', 'projects', projectFolderName(spaceOf(folder)));
  const helpers = path.join(dir, id, 'subagents');
  mkdirSync(helpers, { recursive: true });
  const timestamp = new Date().toISOString();
  const line = (type: string, content: unknown, more: object = {}): string =>
    `${JSON.stringify({ type, sessionId: id, cwd: folder, timestamp, message: { role: type, content, ...more } })}\n`;
  writeFileSync(path.join(dir, `${id}.jsonl`), line('user', 'pass  the tests'));
  writeFileSync(
    path.join(helpers, 'agent-h1.jsonl'),
    line('user', 'find it') +
      line('assistant', [{ type: 'text', text: said }], { stop_reason: 'end_turn', model: 'm' }),
  );
}

describe('the sessions in status (FR-12.17)', () => {
  it("lists the project's, with whether each is open", async () => {
    const home = await fleet([]);
    expect(await ok(home, ['status'])).not.toContain('last active');
    const started = await withCore(home, async (ledger) => {
      const start = (key: string, folder: string, pid: number) =>
        ledger.startSession({ key, folder, tool: 'claude', pid });
      const here = await start('claude:1', home, process.pid);
      const left = await start('claude:2', home, process.pid);
      const elsewhere = await start('claude:3', projectFolder(home, 'site'), process.pid);
      await ledger.leaveSession(left.id);
      return { here: here.id, left: left.id, elsewhere: elsewhere.id };
    });
    const full = JSON.parse(await ok(home, ['status', '--json', '--full'])) as {
      sessions: { id: string; state: string }[];
    };
    const states = Object.fromEntries(full.sessions.map((one) => [one.id, one.state]));
    expect(states).toEqual({ [started.here]: 'open', [started.left]: 'left' });
    // The everyday view counts the open ones; --all lists them.
    expect(await ok(home, ['status'])).toContain(' · 1 session open · ');
    const text = await ok(home, ['status', '--all']);
    expect(text).toMatch(/^session +agent tool +last active +state$/m);
    expect(text).toMatch(/^claude session .* open$/m);
  });
});

describe('helpers --all', () => {
  it(
    "lists the helpers of every folder a session ran antctl in, not only this one's",
    { timeout: PATIENT_MS },
    async () => {
      const home = await fleet([]);
      const userHome = tempDir();
      const site = projectFolder(home, 'site');
      writeHelper(userHome, site, 'one', 'found it');
      await withCore(home, (ledger) =>
        ledger.startSession({ key: 'claude:1', folder: site, tool: 'claude', pid: process.pid }),
      );
      const env = { HOME: userHome, USERPROFILE: userHome };
      expect(JSON.parse(await ok(home, ['helpers', '--json'], env))).toEqual([]);
      const all = JSON.parse(await ok(home, ['helpers', '--all', '--json'], env)) as object[];
      expect(all).toMatchObject([
        {
          space: spaceOf(site),
          session: 'one',
          sessionLabel: 'another session "pass the tests"',
          fullResult: 'found it',
        },
      ]);
    },
  );
});
