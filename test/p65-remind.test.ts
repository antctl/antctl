// P65: a session is reminded of a question it was told and that still waits, at most once every
// `remind_minutes` and only after a turn antctl didn't cause itself; without a terminal manager the
// next command says it. Covers FR-17.34, FR-17.35, FR-15.04.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import type { Ledger, SessionRow } from '../src/ledger/ledger.js';
import type { HerdrClient } from '../src/runtime/herdr/client.js';
import {
  bannerText,
  deliverToSessions,
  deliveryMessage,
  type WaitingItem,
} from '../src/sessions/deliver.js';
import {
  dueReminders,
  lastSaid,
  ownTurn,
  reminderMessage,
  waitedText,
} from '../src/sessions/remind.js';
import { loadSettings } from '../src/settings/settings.js';
import { fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const HALF_HOUR = 30 * 60_000;

const item = (id: string, question = 'Ship it?'): WaitingItem => ({
  id,
  kind: 'question',
  what: 'ana asks',
  question,
  answers: [],
  commands: [`antctl answer ${id} "<answer>"`],
  createdAt: new Date(Date.now() - 65 * 60_000).toISOString(),
});

/** Makes what the session was last told `minutes` older. */
async function age(ledger: Ledger, session: string, minutes: number): Promise<void> {
  const said = await lastSaid(ledger, session);
  const at = Object.fromEntries(
    Object.entries(said.at).map(([id, was]) => [
      id,
      new Date(Date.parse(was) - minutes * 60_000).toISOString(),
    ]),
  );
  await ledger.setCursor(`question-reminder:${session}`, JSON.stringify({ ...said, at }));
}

/** A question for the owner, sent to `session`; its id. */
async function ask(home: string, session: string, question: string): Promise<string> {
  const run = await liveRun(home, 'person:ana');
  return withCore(home, async (ledger) => {
    const caller = ledger.as(runCaller(run.identity));
    const { id } = await caller.raiseRequest({ to: 'you', question });
    await ledger.routeRequests(session, [id]);
    return id;
  });
}

describe('when a reminder is due (P65)', () => {
  const now = Date.now();
  const ago = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();
  const none = { turn: null, at: {} };

  it('is due the set time after the question was last named', () => {
    const told = [{ item: item('a'), at: ago(40) }];
    const every = { everyMs: HALF_HOUR, withNew: false, now };
    expect(dueReminders(told, none, every)).toHaveLength(1);
    expect(dueReminders(told, { turn: 3, at: { a: ago(10) } }, every)).toHaveLength(0);
    expect(dueReminders(told, none, { ...every, everyMs: 0 })).toHaveLength(0);
  });

  it('waits until all are due, and goes along with a new question', () => {
    const told = [
      { item: item('a'), at: ago(40) },
      { item: item('b'), at: ago(5) },
    ];
    const due = (withNew: boolean): string[] =>
      dueReminders(told, none, { everyMs: HALF_HOUR, withNew, now }).map((one) => one.id);
    expect(due(false)).toEqual([]);
    expect(due(true)).toEqual(['a']);
  });

  it('counts only a turn antctl did not cause', () => {
    expect(ownTurn(8, 7)).toBe('not-yet');
    expect(ownTurn(9, 7)).toBe('took');
    expect(ownTurn(2, 7)).toBe('count-from-here');
    expect(ownTurn(2, null)).toBe('count-from-here');
    expect(ownTurn(undefined, 7)).toBe('not-yet');
  });

  it('says it short, with the command and how long it has waited', () => {
    const text = reminderMessage([item('a', `Ship\n it? ${'x'.repeat(400)}`)]);
    expect(text).toContain('not from the owner');
    expect(text).toMatch(/ana asks \(1h 5m\).*"Ship it\? x+…"/);
    expect(text).toContain('antctl answer a "<answer>"');
    expect(text).toContain("Don't answer for the owner");
    expect(text.length).toBeLessThan(600);
    const from = (minutes: number): string => waitedText(ago(minutes), now);
    expect([from(0), from(40), from(125), from(27 * 60)]).toEqual(['0m', '40m', '2h 5m', '1d 3h']);
  });
});

describe('text from an agent in what a session is told (FR-17.21)', () => {
  it('holds no control character but line breaks, and every line of it is marked', () => {
    // An escape code split by a whole one, a lone carriage return, and a turned reading direction.
    const asked = item('q1', 'one\rtwo \u001b[20\u001b[201~1~\rthree\u0007 \u202efour\ttab 👩‍💻');
    for (const text of [deliveryMessage([asked]), bannerText([asked])]) {
      expect(text).not.toMatch(/(?!\n)\p{Cc}|\u202e/u);
      const lines = text.split('\n');
      expect(lines).toContain('   > one');
      expect(lines.some((line) => line.startsWith('   > two'))).toBe(true);
      expect(lines.some((line) => /^ {3}> three four {2}tab 👩‍💻$/u.test(line))).toBe(true);
    }
    expect(reminderMessage([{ ...asked, what: 'ana\r\u001b[2Jasks' }])).not.toMatch(
      /(?!\n)\p{Cc}/u,
    );
  });
});

describe('the setting (FR-15.04)', () => {
  it('is 30 minutes unless you set it, and 0 turns it off', async () => {
    const home = await fleet([]);
    expect((await loadSettings(home)).settings.remindMs).toBe(HALF_HOUR);
    writeFileSync(path.join(home, 'antctl.toml'), 'remind_minutes = 0\n');
    expect((await loadSettings(home)).settings.remindMs).toBe(0);
  });
});

describe('a reminder typed into the terminal (FR-17.34)', () => {
  it('comes once, after a turn of its own, and never while the session is idle', async () => {
    const home = await fleet(['ana']);
    const web = projectFolder(home, 'web');
    await ok(home, ['project', 'add', 'web', web]);
    const session: SessionRow = await withCore(home, (ledger) =>
      ledger.startSession({
        ...{ key: 'claude:one', folder: web, tool: 'claude' },
        ...{ pid: process.pid, terminal: 't1' },
      }),
    );
    const id = await ask(home, session.id, 'Ship it?');
    const typed: string[] = [];
    let turn = 7;
    const client = {
      get: () =>
        Promise.resolve({
          ...{ state: 'live', foreground: { name: 'claude' }, status: { state: 'idle' } },
          turn,
        }),
      sendWhenIdle: (_: string, text: string) => {
        typed.push(text);
        return Promise.resolve({ turn, started: true, status: 'working' });
      },
    } as unknown as HerdrClient;
    await withCore(home, async (ledger) => {
      const pass = async (remindMs = HALF_HOUR): Promise<number> => {
        const before = typed.length;
        await deliverToSessions(
          { ledger, client: () => Promise.resolve(client), enabled: true, remindMs },
          new Set(),
        );
        return typed.length - before;
      };
      expect(await pass()).toBe(1);
      expect(typed[0]).toContain('Ship it?');
      // Told, and its own turn is the only one since: nothing more, however late it is.
      await age(ledger, session.id, 40);
      turn = 8;
      expect(await pass()).toBe(0);
      // The session worked once more: due now, unless reminders are off.
      turn = 9;
      expect(await pass(0)).toBe(0);
      expect(await pass()).toBe(1);
      expect(typed[1]).toContain('Still waiting for the owner');
      expect(typed[1]).toContain('Ship it?');
      // Not again within the half hour, though it works on.
      turn = 12;
      expect(await pass()).toBe(0);
      await age(ledger, session.id, 40);
      await ok(home, ['answer', id, 'yes']);
      expect(await pass()).toBe(0);
    });
  });
});

describe('without a terminal manager (FR-17.35)', () => {
  it("the session's next command says it, at most once in the time", async () => {
    const home = await fleet(['ana']);
    const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'plain' };
    const says = async (): Promise<string> => {
      const { code, stderr } = await cli(home, ['person', 'show', 'ana'], env);
      expect(code, stderr).toBe(0);
      return stderr;
    };
    const session = await withCore(home, (ledger) =>
      ledger.startSession({ key: 'claude:plain', folder: home, tool: 'claude', pid: process.pid }),
    );
    await ask(home, session.id, 'Ship it?');
    expect(await says()).toContain("this session wasn't told yet");
    expect(await says()).not.toContain('Ship it?');
    await withCore(home, (ledger) => age(ledger, session.id, 40));
    const again = await says();
    expect(again).toContain('still waiting for the owner');
    expect(again).toContain('Ship it?');
    expect(await says()).not.toContain('Ship it?');
  });
});
