// P32 part 1: a tool's limits checked again on their own (ADR-0030 point 13, FR-13): when a check is
// due, which pool takes which window, the Codex session-file report, a files step read by the pool
// checks, and the daemon-less and turn-check paths of `refreshLimits`.
// Covers FR-13.24.
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DetectPlanSchema } from '../src/adapters/contract.js';
import { coreCaller } from '../src/cli/caller.js';
import { limitLines } from '../src/daemon/daemon.js';
import { callChecked, ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { QUOTA_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import { resolveProgram } from '../src/proc/resolve.js';
import { quotaCheck } from '../src/quota/pools.js';
import { checkDue, limitsDue, refreshLimits, windowsByPool } from '../src/quota/refresh.js';
import { findNewestFiles, readSessionFiles } from '../src/runs/session-files.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool, quotaFile } from './fake-adapter.js';
import { tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';
import { folder } from './work-helpers.js';

const MINUTE = 60_000;
const T0 = Date.parse('2030-01-01T00:00:00.000Z');

const open: { ledger: Ledger; host: ModHost }[] = [];
afterEach(async () => {
  for (const { ledger, host } of open.splice(0)) {
    await host.stop();
    await ledger.close();
  }
});

describe('when a check is due (P32)', () => {
  const everyMs = 5 * MINUTE;

  it('is due once the latest report and the latest try are both old', () => {
    expect(checkDue({ now: T0, everyMs })).toBe(true);
    expect(checkDue({ now: T0, reportedAt: T0 - 6 * MINUTE, everyMs })).toBe(true);
    expect(checkDue({ now: T0, reportedAt: T0 - 4 * MINUTE, everyMs })).toBe(false);
    // A try a moment ago holds the next one off, found or not.
    const old = T0 - 60 * MINUTE;
    expect(checkDue({ now: T0, reportedAt: old, triedAt: T0 - MINUTE, everyMs })).toBe(false);
    expect(checkDue({ now: T0, reportedAt: old, triedAt: T0 - 5 * MINUTE, everyMs })).toBe(true);
  });

  it('keeps the turn check at its longer interval', () => {
    const turnMs = DEFAULT_SETTINGS.quota.turnCheckMinutes * MINUTE;
    expect(DEFAULT_SETTINGS.quota.refreshMinutes).toBe(5);
    expect(DEFAULT_SETTINGS.quota.turnCheckMinutes).toBe(30);
    expect(checkDue({ now: T0, reportedAt: T0 - 29 * MINUTE, everyMs: turnMs })).toBe(false);
    expect(checkDue({ now: T0, reportedAt: T0 - 31 * MINUTE, everyMs: turnMs })).toBe(true);
  });
});

describe('what the log says of the checks', () => {
  it('is said again only when the outcome changed', () => {
    const said = new Map<string, string>();
    const check = (windows: number, failed?: string): string[] =>
      limitLines(
        [{ tool: 'codex', via: 'report', pools: ['p'], windows, ...(failed ? { failed } : {}) }],
        said,
      );
    expect(check(2)).toEqual([
      "limits of codex checked through the tool's own report: 2 window(s)",
    ]);
    expect(check(2)).toEqual([]);
    expect(check(0, 'no file')).toHaveLength(1);
    expect(check(0, 'no file')).toEqual([]);
    expect(check(2)).toHaveLength(1);
  });
});

describe('which pool takes a reported window (P32)', () => {
  const reported = [
    { name: 'gemini-weekly', used: 0.7 },
    { name: '3p-weekly', used: 0 },
  ];

  it('gives a pool that names its windows those, and the rest to the pools that name none', () => {
    const split = windowsByPool(
      reported,
      new Map([
        ['antigravity-gemini', [{ name: 'gemini-weekly' }]],
        ['antigravity-claude-and-gpt', [{ name: '3p-weekly' }]],
      ]) as never,
    );
    expect(split.get('antigravity-gemini')).toEqual([reported[0]]);
    expect(split.get('antigravity-claude-and-gpt')).toEqual([reported[1]]);
    const rest = windowsByPool(
      reported,
      new Map([
        ['named', [{ name: 'gemini-weekly' }]],
        ['plain', [{ period: '5h' }]],
      ]) as never,
    );
    expect(rest.get('plain')).toEqual([reported[1]]);
  });
});

/** A Codex session file's `token_count` line carrying `rate_limits`. */
function sessionLine(used: number): string {
  return `${JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: used, window_minutes: 43200, resets_at: 1799669887 },
        secondary: null,
      },
    },
  })}\n`;
}

describe('Codex reports its limits from its session files (P32)', () => {
  it('reads the last rate limits of the newest file that has them', () => {
    const windows = codex.parseQuota({
      outputs: {},
      files: [
        { path: 'new.jsonl', content: '{"type":"session_meta"}\n' },
        { path: 'mid.jsonl', content: `${sessionLine(1)}${sessionLine(2)}{"cut` },
        { path: 'old.jsonl', content: sessionLine(9) },
      ],
    });
    expect(windows).toEqual([
      {
        name: 'primary',
        used: 0.02,
        minutes: 43200,
        period: 'monthly',
        resetsAt: new Date(1799669887 * 1000).toISOString(),
      },
    ]);
    expect(codex.parseQuota({ outputs: {}, files: [] })).toEqual([]);
  });

  it('asks for the newest of its session files, a bounded few', () => {
    const steps = codex.quotaCheck();
    expect(steps.commands).toBeUndefined();
    expect(steps.files?.length).toBeGreaterThan(0);
    for (const spec of steps.files ?? []) {
      expect(spec).toMatchObject({ depth: 4 });
      expect(spec.newest).toBeLessThanOrEqual(10);
    }
  });
});

describe('a files step in a limit check (P32)', () => {
  /** Writes a session file under `<root>/<day>/`, with a modification time. */
  function write(root: string, day: string, name: string, used: number, mtime: number): void {
    const dir = path.join(root, day);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    writeFileSync(file, sessionLine(used));
    utimesSync(file, mtime / 1000, mtime / 1000);
  }

  it('finds the newest files by time, newest first, and no more than asked', async () => {
    const root = path.join(tempDir(), 'sessions');
    write(root, '2030/01/01', 'rollout-a.jsonl', 1, T0);
    write(root, '2030/01/02', 'rollout-b.jsonl', 2, T0 + 2 * MINUTE);
    write(root, '2030/01/02', 'rollout-c.jsonl', 3, T0 + MINUTE);
    const found = findNewestFiles([{ dir: root, depth: 4, newest: 2 }], {});
    const files = await readSessionFiles(found);
    expect(files.map((one) => path.basename(one.path))).toEqual([
      'rollout-b.jsonl',
      'rollout-c.jsonl',
    ]);
    // A folder that isn't there finds none, and neither does a spec without `newest`.
    expect(findNewestFiles([{ dir: path.join(root, 'nope'), depth: 4, newest: 2 }], {})).toEqual(
      [],
    );
    expect(findNewestFiles([{ dir: root, depth: 4 }], {})).toEqual([]);
  });

  it("is read by the pool checks through the tool's own adapter", async () => {
    const home = await folder();
    const user = tempDir();
    write(path.join(user, '.codex', 'sessions'), '2030/01/02', 'rollout-x.jsonl', 5, T0);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    open.push({ ledger, host });
    const part = (await new PartsLoader({ home }).resolve('adapter', 'codex'))!.part;
    const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
    // The program isn't run: a files step has no command.
    const program = resolveProgram(plan.program, process.env) ?? { program: 'codex', prefix: [] };
    const check = await quotaCheck(
      {
        home,
        env: { USERPROFILE: user, HOME: user },
        settings: DEFAULT_SETTINGS,
        ledger,
        host,
      },
      part,
      program as never,
    );
    expect(check.has).toBe(true);
    expect(check.windows).toMatchObject([{ name: 'primary', used: 0.05, period: 'monthly' }]);
  });
});

/** A colony with the fake tool (a no-model check) and a tool that tells only in a turn. */
async function colony() {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  writePart(home, 'quiet', {
    code: `
export function detect() { return { program: { command: 'node', paths: [${JSON.stringify(process.execPath)}] }, commands: [{ id: 'version', args: ['--version'] }] }; }
export function testModel(models) { return models[0]; }
export function quotaCheck() { return {}; }
export function parseQuota() { return []; }
`,
  });
  appendFileSync(
    path.join(home, 'lanes.toml'),
    '\n[lanes."quiet/m"]\ntool = "quiet"\nmodel = "m"\nvendor = "quietco"\npool = "quiet-plan"\ntier = "mid"\n\n[pools.quiet-plan]\nspare_threshold = 70\n',
  );
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const host = new ModHost({ env: { ...process.env } });
  open.push({ ledger, host });
  await ledger.setLaneStates([
    { lane: 'fake/report', state: 'ready' },
    { lane: 'quiet/m', state: 'ready' },
  ]);
  const loader = new PartsLoader({ home });
  // The ledger stamps its rows with the real time, so the clock starts there.
  const start = Date.now();
  let now = start;
  const deps = () => ({
    home,
    env: process.env,
    settings: DEFAULT_SETTINGS,
    ledger,
    host,
    loader,
    clock: () => now,
  });
  const report = (used: number) =>
    writeFileSync(
      quotaFile(sessions),
      JSON.stringify({ windows: [{ name: 'five_hour', period: '5h', used }] }),
    );
  return { ledger, deps, report, at: (ms: number) => (now = start + ms) };
}

describe('checking the limits again on their own (P32)', () => {
  it("records the tool's windows, waits out its interval, then asks again", async () => {
    const { ledger, deps, report, at } = await colony();
    report(0.4);
    const first = await refreshLimits(deps(), { tools: ['fake'] });
    expect(first).toMatchObject([
      { tool: 'fake', via: 'report', pools: ['fake-plan'], windows: 1 },
    ]);
    expect((await ledger.poolWindows()).get('fake-plan')).toMatchObject([
      { name: 'five_hour', used: 0.4 },
    ]);
    // Fresh: nothing asked, nothing written.
    report(0.6);
    at(MINUTE);
    expect(await refreshLimits(deps(), { tools: ['fake'] })).toEqual([]);
    expect((await ledger.poolWindows()).get('fake-plan')?.[0]?.used).toBe(0.4);
  });

  it('asks again once the report is older than the interval, as `status` finds out first', async () => {
    const { ledger, deps, report } = await colony();
    // The report's age is its row's time, which a test can't set, so the clock moves on instead.
    report(0.4);
    await refreshLimits(deps(), { tools: ['fake'] });
    const later = { ...deps(), clock: () => Date.now() + 6 * MINUTE };
    expect(await limitsDue(later)).toContain('fake');
    report(0.6);
    await refreshLimits(later, { tools: ['fake'] });
    expect((await ledger.poolWindows()).get('fake-plan')?.[0]?.used).toBe(0.6);
    expect(await ledger.history({ type: QUOTA_EVENTS.report })).toHaveLength(2);
  });

  it('notes a check that found nothing, and does not repeat it before the interval', async () => {
    const { ledger, deps, at } = await colony();
    const first = await refreshLimits(deps(), { tools: ['fake'] });
    expect(first).toMatchObject([{ tool: 'fake', windows: 0, failed: 'no windows in its report' }]);
    at(MINUTE);
    expect(await refreshLimits(deps(), { tools: ['fake'] })).toEqual([]);
    expect(await ledger.history({ type: QUOTA_EVENTS.report })).toHaveLength(1);
  });

  it('runs a check turn only for a tool that tells in a turn, with the daemon, at the turn interval', async () => {
    const { ledger, deps } = await colony();
    const picked: string[] = [];
    const turn = async (pick: { name: string }) => {
      picked.push(pick.name);
      // The turn's own run records the windows it reported, as after any run.
      await ledger.reportWindows({
        pool: 'quiet-plan',
        tool: 'quiet',
        via: 'report',
        windows: [{ name: 'five_hour', period: '5h', used: 0.1 }],
      });
      return { reason: 'finished' };
    };
    // Without the daemon (no `turn`) none runs.
    await refreshLimits(deps(), { tools: ['quiet'] });
    expect(picked).toEqual([]);
    // With it, once its turn interval is up since its last report.
    const day = { ...deps(), clock: () => Date.now() + 40 * MINUTE };
    const done = await refreshLimits(day, { tools: ['quiet'], turn });
    expect(picked).toEqual(['quiet/m']);
    expect(done).toMatchObject([{ tool: 'quiet', via: 'turn', windows: 1 }]);
    // Ten minutes on, its turn is not due again for thirty.
    const soon = { ...deps(), clock: () => Date.now() + 10 * MINUTE };
    await refreshLimits(soon, { tools: ['quiet'], turn });
    expect(picked).toHaveLength(1);
  });

  it('stops asking a tool whose check turn finished with no window at all', async () => {
    const { deps } = await colony();
    let turns = 0;
    const turn = async () => {
      turns++;
      return { reason: 'finished' };
    };
    await refreshLimits(deps(), { tools: ['quiet'], turn });
    expect(turns).toBe(1);
    const much = { ...deps(), clock: () => Date.now() + 600 * MINUTE };
    await refreshLimits(much, { tools: ['quiet'], turn });
    expect(turns).toBe(1);
  });
});
