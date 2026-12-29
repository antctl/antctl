// P57 phase 3: long life. When a kept conversation starts anew and from what, and what a person that is
// on does by itself: its checks, the command before them, and finding work up to a budget.
// Covers FR-09.41, FR-09.42.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ownChecks } from '../src/daemon/kept-checks.js';
import { scanWakes } from '../src/daemon/wake.js';
import { QUOTA_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { runDirs } from '../src/runs/folder.js';
import { nextOwn } from '../src/runs/kept-own.js';
import { keptSession, keptSoFar, noteRenewal, renewalDue } from '../src/runs/kept.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { cli } from './work-helpers.js';

const MINUTE = 60_000;
const HAIKU = 'claude-code/haiku';

/** One ended run of ana's kept conversation, with its size and its tokens. */
async function turn(ledger: Ledger, home: string, context: number, tokens = 10): Promise<string> {
  const kept = (await ledger.kept())[0]!;
  const run = await ledger.startRun({
    kind: 'wake',
    lane: HAIKU,
    why: 'test',
    effort: 'low',
    agent: kept.agent,
  });
  await ledger.setRunSession(run.id, `session-${run.id}`);
  await ledger.keptRun(kept, run.id);
  await ledger.append({
    type: QUOTA_EVENTS.usage,
    body: {
      run: run.id,
      task: null,
      lane: HAIKU,
      pool: 'claude',
      goal: null,
      effort_used: null,
      unit: 'tokens',
      source: 'reported',
      amounts: { input: tokens },
      context,
    },
  });
  await ledger.endRun(run.id, { reason: 'finished' });
  mkdirSync(runDirs(home, kept.id).dir, { recursive: true });
  return run.id;
}

describe('a kept conversation starts anew (P57)', () => {
  it('past its size, or on another lane, from its note', async () => {
    const home = await fleet(['ana', 'bo']);
    await ok(home, ['on', 'ana']);
    await withCore(home, async (ledger) => {
      const kept = async () => (await ledger.kept())[0]!;
      const due = async (size: number, lane?: string) =>
        (await renewalDue(ledger, home, await kept(), size, lane ? { lane } : undefined))?.why;
      expect(await due(100)).toBeUndefined();
      const run = await turn(ledger, home, 500);
      expect(await due(500)).toBeUndefined();
      expect(await due(0)).toBeUndefined();
      expect(await due(100)).toContain('long');
      expect(await due(500, HAIKU)).toBeUndefined();
      expect(await due(500, 'codex/luna')).toContain('codex/luna');
      expect(await keptSession(ledger, home, await kept(), HAIKU)).toMatchObject({ run });

      await noteRenewal(
        ledger,
        await kept(),
        run,
        'its conversation got long',
        'the boat is green',
      );
      expect(await due(100)).toBeUndefined();
      expect(await keptSession(ledger, home, await kept(), HAIKU)).toEqual({
        fresh: 'its conversation got long',
      });
      expect((await keptSoFar(ledger, await kept())).join('\n')).toContain('the boat is green');
      const next = await turn(ledger, home, 50);
      expect(await keptSession(ledger, home, await kept(), HAIKU)).toMatchObject({ run: next });
    });
  });

  it('with no note, from the last messages', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['on', 'ana']);
    await ok(home, ['message', 'ana', 'paint it green']);
    await withCore(home, async (ledger) => {
      const run = await turn(ledger, home, 500);
      const kept = (await ledger.kept())[0]!;
      await noteRenewal(ledger, kept, run, 'its rules changed', '');
      const told = (await keptSoFar(ledger, (await ledger.kept())[0]!)).join('\n');
      expect(told).toContain('paint it green');
    });
  });
});

describe('what a person that is on does by itself (P57)', () => {
  /** One look at what is due at `now`, waiting for the commands it started. */
  async function look(ledger: Ledger, now: number): Promise<number | undefined> {
    const asking = new Set<string>();
    const settled = Promise.withResolvers<void>();
    const { nextAt } = await ownChecks(
      {
        ledger,
        settings: DEFAULT_SETTINGS,
        env: process.env,
        asking,
        done: settled.resolve,
        log: () => {},
      },
      now,
    );
    if (asking.size > 0) await settled.promise;
    return nextAt;
  }

  it('looks around when its time comes, once, and not while something else waits', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['on', 'ana', '--check-every', '5m', '--check', 'the open pull requests']);
    await withCore(home, async (ledger) => {
      const now = Date.now();
      expect(await look(ledger, now)).toBeGreaterThan(now + 4 * MINUTE);
      expect(await ledger.pendingItems()).toEqual([]);
      await look(ledger, now + 6 * MINUTE);
      await look(ledger, now + 12 * MINUTE);
      expect(await ledger.pendingItems()).toHaveLength(1);
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, now);
      expect(scan.ready[0]?.kept?.agent).toBe('person:ana');
    });
    expect(await ok(home, ['status', '--all'])).toContain('looks by itself next');
    await ok(home, ['on', 'ana', '--only-wait']);
    expect((await withCore(home, (ledger) => ledger.kept()))[0]?.check).toBeUndefined();
  });

  it('asks its command first: nothing new costs nothing', async () => {
    const home = await fleet(['ana']);
    const every = ['--check-every', '5m', '--check', 'the inbox'];
    await ok(home, ['on', 'ana', ...every, '--check-if', 'exit 1']);
    await withCore(home, async (ledger) => {
      await look(ledger, Date.now() + 6 * MINUTE);
      expect((await ledger.kept())[0]?.checked).toMatchObject({ kind: 'check', found: false });
      expect(await ledger.pendingItems()).toEqual([]);
    });
    await ok(home, ['on', 'ana', ...every, '--check-if', 'echo two new']);
    await withCore(home, async (ledger) => {
      await look(ledger, Date.now() + 6 * MINUTE);
      const item = (await ledger.pendingItems())[0]!;
      expect((await ledger.row(item.about))?.body).toMatchObject({ found: true });
      expect(JSON.stringify((await ledger.row(item.about))?.body)).toContain('two new');
    });
  });

  it('finds work until the budget of the day is used, and waits when there was none', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['on', 'ana', '--find-work', '--budget', '1k']);
    await withCore(home, async (ledger) => {
      const now = Date.now();
      await look(ledger, now);
      const items = await ledger.pendingItems();
      expect(items).toHaveLength(1);
      await ledger.consumeItems(items.map((item) => item.id));
      await turn(ledger, home, 50);
      const next = async () =>
        (await nextOwn(ledger, (await ledger.kept())[0]!, DEFAULT_SETTINGS, now))!;
      // It did nothing: it looks again later.
      expect((await next()).at).toBeGreaterThan(now + 50 * MINUTE);
      // The budget is used: tomorrow.
      await turn(ledger, home, 50, 2_000);
      const at = new Date((await next()).at);
      expect([at.getHours(), at.getMinutes(), at.getTime() > now]).toEqual([0, 0, true]);
    });
  });

  it('refuses options that do not go together', async () => {
    const home = await fleet(['ana']);
    for (const wrong of [
      ['--check', 'x'],
      ['--find-work'],
      ['--budget', '1k'],
      ['--check-every', '5s'],
      ['--find-work', '--budget', 'much'],
    ]) {
      expect((await cli(home, ['on', 'ana', ...wrong])).code).not.toBe(0);
    }
    expect(await withCore(home, (ledger) => ledger.kept())).toEqual([]);
  });
});

describe('changed rules (P57)', () => {
  it('make the conversation start anew before it goes on', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['on', 'ana']);
    await withCore(home, async (ledger) => {
      const { createHash } = await import('node:crypto');
      const { readFileSync } = await import('node:fs');
      const run = await turn(ledger, home, 50);
      const file = 'persons/ana/rules.md';
      const full = path.join(home, file);
      const hash = createHash('sha256').update(readFileSync(full, 'utf8')).digest('hex');
      await ledger.append({
        type: 'run.context',
        body: { run, files: [{ layer: 1, from: 'folder', path: file, hash }], brief_hash: 'x' },
      });
      const due = async () =>
        (await renewalDue(ledger, home, (await ledger.kept())[0]!, 0, { lane: HAIKU }))?.why;
      expect(await due()).toBeUndefined();
      appendFileSync(full, '\nBe brief.\n');
      expect(await due()).toContain('rules changed');
    });
  });
});
