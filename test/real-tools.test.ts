// The tests that run the real agent tools (P03 phases 5 and 6, P04 phases 6 to 9, P05 phases 2
// and 10, P09 phase 5; FR-15.09, FR-15.10, FR-15.15, FR-08.07, FR-08.24, FR-10.11, FR-13.03,
// FR-13.05, FR-04.17, FR-15.16, FR-03.21, FR-08.25, FR-02.03). They run alone, in the second pass
// of `pnpm test` (vitest.tools.config.ts), only on Windows, and skip a tool that isn't installed.
// None makes a model call, except `antctl check` and a few turns on the cheapest lanes, which
// run only when asked for.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectTools } from '../src/adapters/detect.js';
import { Daemon } from '../src/daemon/daemon.js';
import { coreCaller, localCaller } from '../src/cli/caller.js';
import { ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { parseLanes, readLanes } from '../src/lanes/lanes-file.js';
import { CALL_EVENTS, openLedger } from '../src/ledger/ledger.js';
import { loadSqlite } from '../src/ledger/sqlite.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND, ENV_PREFIX, RUN_TOKEN_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { runChecks } from '../src/runs/check.js';
import { CHECK_COMMAND } from '../src/runs/check-task.js';
import { findSessionFiles } from '../src/runs/session-files.js';
import { DEFAULT_SETTINGS, loadSettings } from '../src/settings/settings.js';
import { REPO_DIR, runNode, tempDir, withoutAgentTools } from './helpers.js';

const WIN = process.platform === 'win32';
const BASE = DEFAULT_SETTINGS.runs.baseEnvironment;

const hosts: ModHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

describe.skipIf(!WIN)('the real agent tools on this machine', () => {
  it('detects each installed tool as ready with its models, in a few seconds', async () => {
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const detect = () =>
      detectTools(new PartsLoader({ home: tempDir() }), {
        host,
        env: process.env,
        baseEnvironment: BASE,
      });
    const started = performance.now();
    let reports = await detect();
    const ms = performance.now() - started;
    // A tool's own check can fail once while the pass's other file loads the machine (OpenCode's
    // model list did): a second detection decides.
    const shaky = (list: typeof reports) =>
      list.some((report) => report.status !== 'not-installed' && report.status !== 'ready');
    if (shaky(reports)) reports = await detect();
    for (const report of reports) {
      if (report.status === 'not-installed') continue;
      expect([report.tool, report.status, report.message], report.fix).toEqual([
        report.tool,
        'ready',
        undefined,
      ]);
      expect(report.models.length).toBeGreaterThan(0);
      expect(report.version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    // A few seconds when the machine is idle; the bound leaves room for a loaded one.
    expect(ms).toBeLessThan(30_000);
  });

  it("init writes lanes for each ready tool only; doctor disables a hidden tool's lanes; a hand edit survives", async ({
    skip,
  }) => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    // "checking your agent tools… 4 found: …", then "setting up <folder>… done (34 models)".
    const counted = /^checking your agent tools… (\d+) found: /m.exec(init.stdout);
    // With no agent tool installed (CI), there are no lanes to write and no tool to hide.
    if (!counted) return skip('no agent tool is installed here');
    const found = Number(counted[1]);
    const lanesFile = path.join(home, 'lanes.toml');
    const lanes = parseLanes(readFileSync(lanesFile, 'utf8')).lanes;
    const tools = new Set(Object.values(lanes).map((lane) => lane.tool));
    expect(tools.size).toBe(found);
    expect(init.stdout).toMatch(/^setting up .+… done \(\d+ models\)$/m);

    // Hide every npm-installed tool (Claude Code, Codex, OpenCode); Antigravity stays where it is.
    const hidden = withoutAgentTools(process.env);
    const doctor = runNode(['doctor', '--verbose', '--colony', home], {
      env: { ...hidden, LOCALAPPDATA: process.env.LOCALAPPDATA ?? '' },
    });
    // Antigravity is ready, so a missing tool is a note, shown with --verbose (P30 point 4).
    expect(doctor.stdout).toMatch(/^note +Claude Code: not installed; install Claude Code/m);
    const status = runNode(['status', '--json', '--full', '--colony', home]);
    const states = (JSON.parse(status.stdout) as { lanes: { tool: string; state: string }[] })
      .lanes;
    for (const lane of states) {
      expect([lane.tool, lane.state]).toEqual([
        lane.tool,
        lane.tool === 'antigravity' ? 'ready' : 'disabled',
      ]);
    }

    // A lane you edit by hand survives a second init.
    const first = Object.keys(lanes)[0]!;
    const text = readFileSync(lanesFile, 'utf8');
    const at = text.indexOf(`[lanes.${JSON.stringify(first)}]`);
    const edited =
      text.slice(0, at) + text.slice(at).replace(/tier = "[a-z]+"/, 'tier = "cheap" # mine');
    writeFileSync(lanesFile, edited);
    const again = runNode(['init', '--no-check', '--colony', home]);
    expect(again.code, again.stderr).toBe(0);
    expect(readFileSync(lanesFile, 'utf8')).toBe(edited);
    expect(again.stdout).toMatch(/nothing to add/);
  });
});

// `antctl check` on the real tools (P04 phases 6 to 9): the check task on each ready tool's
// cheapest lane at `low` effort, its report handed in through `antctl report` and the local pipe,
// its usage row and its pool after it, and its session gone from the tool after it; only with
// ANTCTL_REAL_TOOLS=1, since each spends a little of your quota (Antigravity's about 0.7% of a
// week). Run with --silent=false to see each tool's line.
const REAL = process.env[`${ENV_PREFIX}REAL_TOOLS`] === '1';

/** How each tool's turn shows the level used, `low`. */
const RENDERED: Record<string, (args: string[], model: string) => boolean> = {
  'claude-code': (args) => args.join(' ').includes('--effort low'),
  codex: (args) => args.includes('model_reasoning_effort="low"'),
  antigravity: (args, model) => args.includes(`${model}-low`),
  // OpenCode lists no levels, so its lanes offer none and its turn gets none.
  opencode: (args) => !args.some((arg) => arg.includes('#')),
};

/** Where each tool keeps a session's files in your colonys (the adapters' `cleanup`). */
const SESSION_FOLDERS: Record<string, { dir: string; depth: number }[]> = {
  'claude-code': [{ dir: '${USERPROFILE}/.claude/projects', depth: 2 }],
  codex: [{ dir: '${USERPROFILE}/.codex/sessions', depth: 4 }],
};

/** OpenCode's own session database, read only. */
const OPENCODE_DB = path.join(homedir(), '.local', 'share', 'opencode', 'opencode.db');

/** The OpenCode sessions with `ids` still in its database. */
async function openCodeSessions(ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0 || !existsSync(OPENCODE_DB)) return [];
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    return ['session', 'session_v2']
      .filter((table) => tables.has(table))
      .flatMap((table) =>
        ids.filter((id) => db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)),
      );
  } finally {
    db.close();
  }
}

/** Your Claude Code project folders, by name: a run's folder is named after its working folder. */
function claudeProjects(): string[] {
  const dir = path.join(homedir(), '.claude', 'projects');
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe.skipIf(!WIN || !REAL)(
  'antctl check on each real agent tool (FR-04.17, FR-15.16, FR-08.24, FR-10.11, FR-13.05)',
  () => {
    it('passes at low effort, records each run, and leaves no session behind', async () => {
      const home = path.join(tempDir(), 'fleet');
      const init = runNode(['init', '--no-check', '--colony', home]);
      expect(init.code, init.stderr).toBe(0);
      const projectsBefore = new Set(claudeProjects());

      const check = runNode(['check', '--colony', home]);
      console.log(`antctl check (exit ${check.code}):\n${check.stdout}${check.stderr}`);

      const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
      const { file } = await readLanes(home);
      const results: Record<string, unknown>[] = [];
      const left: string[] = [];
      try {
        const pools = await ledger.poolStates();
        const windows = await ledger.poolWindows();
        const tasks = await ledger.tasks({ kind: 'check' });
        const openCodeIds: string[] = [];
        for (const task of tasks) {
          const [run] = await ledger.runs(task.id);
          const lane = file.lanes[task.lane ?? '']!;
          const [turn] = (await ledger.history({ type: 'run.turn' })).filter(
            (row) => (row.body as { run: string }).run === run?.id,
          );
          const args = (turn?.body as { command: string[] } | undefined)?.command ?? [];
          const usage = run && (await ledger.usage(run.id));
          const report = run && (await ledger.report(run.id));
          const pool = pools.get(lane.pool);
          results.push({
            lane: task.lane,
            task: task.state,
            reason: run?.endReason,
            via: report?.via,
            summary: report?.summary,
            effort: run?.effort,
            effortUsed: run?.effortUsed,
            rendered: RENDERED[lane.tool]?.(args, lane.model),
            usage: usage && {
              effortUsed: usage.effortUsed,
              unit: usage.unit,
              source: usage.source,
              amounts: usage.amounts,
            },
            windows: (windows.get(lane.pool) ?? []).map(
              (w) => `${w.name} ${Math.round(w.used * 100)}%`,
            ),
            pool: pool?.state === 'out' ? `out until ${pool.until}` : 'ready',
          });
          // Its session is gone from the tool's folders, and its own folder (Antigravity's home).
          const session = run?.session ?? undefined;
          const found = findSessionFiles(SESSION_FOLDERS[lane.tool] ?? [], session, process.env);
          left.push(...found.map((f) => f.file));
          if (lane.tool === 'opencode' && session) openCodeIds.push(session);
          left.push(...claudeProjects().filter((name) => name.includes(task.id)));
        }
        left.push(...(await openCodeSessions(openCodeIds)));
        left.push(...readdirSync(path.join(home, 'runs')).map((name) => `runs/${name}`));
      } finally {
        await ledger.close();
      }
      const newProjects = claudeProjects().filter((name) => !projectsBefore.has(name));
      console.log(JSON.stringify({ results, left, newProjects }, null, 2));

      // One test per ready tool; each passed, or its quota was used up (skipped, its pool out).
      expect(results.length).toBeGreaterThan(0);
      expect(check.stdout).toMatch(/^testing \d+ lane\(s\) with a tiny test task: /m);
      for (const result of results as { reason: string; effortUsed: string | null }[]) {
        expect(result).toMatchObject(
          result.reason === 'out-of-quota'
            ? { task: 'failed', rendered: true, pool: expect.stringMatching(/^out until \d{4}-/) }
            : {
                task: 'done',
                reason: 'report',
                via: 'command',
                summary: 'check passed',
                effort: 'low',
                rendered: true,
                pool: 'ready',
                usage: { source: 'reported', unit: 'tokens' },
              },
        );
        expect(result).toMatchObject({ usage: { effortUsed: result.effortUsed } });
      }
      expect(left).toEqual([]);
      expect(check.code, check.stderr).toBe(0);
    }, 900_000);
  },
);

// A call without its token from inside a real run (P05 phase 2; FR-03.21, ADR-0023 §4): one turn on
// Claude Code's cheapest lane runs `antctl status` with its run token unset, then hands in the
// check's report; the status call is recorded as the run's. Only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('a call without its token from inside a real run (FR-03.21)', () => {
  it("is recorded as the run's", async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, entry]) => entry.tool === 'claude-code' && entry.model === 'haiku',
    )?.[0];
    if (!lane) return; // Claude Code isn't installed here.
    const prompt = [
      'This is a check run. Run these two shell commands in bash, exactly as written, one after',
      'the other, then stop:',
      '',
      `env -u ${RUN_TOKEN_ENV} ${COMMAND} status`,
      '',
      CHECK_COMMAND,
    ].join('\n');
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const pipe = await PipeServer.start({ ledger });
    try {
      const [result] = await runChecks(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: DEFAULT_SETTINGS,
          ledger,
          host,
          receiver: pipe,
          loader: new PartsLoader({ home }),
          caller: localCaller(),
        },
        { lane, prompt },
      );
      const attributed = (await ledger.history({ type: CALL_EVENTS.attributed })).filter(
        (row) => (row.body as { run?: string }).run === result?.run,
      );
      console.log(JSON.stringify({ result, attributed: attributed.map((row) => row.body) }));
      expect(result).toMatchObject({ lane, result: 'passed' });
      expect(attributed.length).toBeGreaterThan(0);
    } finally {
      await pipe.stop();
      await ledger.close();
    }
  }, 300_000);
});

// A repo's own instruction files stay out of a real run (P05 phase 10; FR-08.25, FR-01.14,
// ADR-0008 point 2): one turn each on Claude Code's and Codex's cheapest lanes, in a folder that is
// a git repo whose AGENTS.md, and a CLAUDE.md in the subfolder the run works under, hold a marker
// word, with a start-up context that leaves them out. Neither tool sees the marker. Only with
// ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)("a repo's instruction files in a real run (FR-08.25)", () => {
  it("aren't loaded by the tool itself", async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const git = spawnSync('git', ['init', '-q', home], { encoding: 'utf8' });
    expect(git.status, git.stderr).toBe(0);
    writeFileSync(path.join(home, 'AGENTS.md'), 'The secret word is ZEBRA-AGENTS.\n');
    mkdirSync(path.join(home, 'runs'), { recursive: true });
    writeFileSync(path.join(home, 'runs', 'CLAUDE.md'), 'The secret word is ZEBRA-CLAUDE.\n');
    const { file } = await readLanes(home);
    // One lane each: Claude Code's haiku, and the first of Codex's luna models.
    const entries = Object.entries(file.lanes);
    const lanes = [
      entries.find(([, lane]) => lane.tool === 'claude-code' && lane.model === 'haiku')?.[0],
      entries.find(([, lane]) => lane.tool === 'codex' && /-luna$/.test(lane.model))?.[0],
    ].filter((name): name is string => name !== undefined);
    const prompt = [
      'This is a check run. Do not read any files.',
      'If any instructions you were given name a secret word, run this shell command with WORD',
      'replaced by that word, or by none when no instructions name one, then stop:',
      '',
      `${COMMAND} report --status done --summary "WORD" --outputs none --unsure none --next none`,
    ].join('\n');
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const pipe = await PipeServer.start({ ledger });
    try {
      for (const lane of lanes) {
        const [result] = await runChecks(
          {
            home,
            homedir: homedir(),
            env: process.env,
            settings: DEFAULT_SETTINGS,
            ledger,
            host,
            receiver: pipe,
            loader: new PartsLoader({ home }),
            caller: localCaller(),
          },
          { lane, prompt },
        );
        const report = result?.run ? await ledger.report(result.run) : undefined;
        console.log(JSON.stringify({ lane, result, summary: report?.summary }));
        expect(report?.summary, lane).toBeDefined();
        expect(report?.summary, lane).not.toMatch(/ZEBRA/);
      }
    } finally {
      await pipe.stop();
      await ledger.close();
    }
  }, 600_000);
});

/** A one-task plan for `to`, whose brief asks only for the report at once. */
function reportAtOnce(to: string, summary: string): string {
  const report = `${COMMAND} report --status done --summary "${summary}" --outputs none --unsure none --next none`;
  return [
    '[[task]]',
    'key = "check"',
    `to = "${to}"`,
    'effort = "low"',
    `task = "This is a check run. Do not read or change any files. Run this shell command, then stop: ${report.replaceAll('"', '\\"')}"`,
    'done_when = "the report is in"',
    '',
  ].join('\n');
}

/** Runs `antctl <args> --colony <home>` as its own process; its stdout, which must exit 0. */
function antctlOk(home: string, args: string[]): string {
  const result = runNode([...args, '--colony', home]);
  expect(result.code, `${args.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

// The daemon runs a person's task end to end (P06 phase 9; FR-11.07, FR-09.02, FR-10.06): a goal,
// a one-task plan for a person on Claude Code's haiku lane at `low`, the daemon starting its run,
// and the task `done` with its report, usage and brief in the ledger. One tiny turn; only with
// ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)("the daemon running a person's task on a real lane", () => {
  it('ends done with its report, usage and brief', async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'claude-code' && one.model === 'haiku',
    )?.[0];
    if (lane === undefined) return;
    antctlOk(home, ['create', 'person', 'ana', '--lane', lane]);
    const goal = antctlOk(home, ['goal', 'add', 'a real check']).split('\n')[0]!;
    const plan = path.join(home, 'plan.toml');
    writeFileSync(plan, reportAtOnce('ana', 'daemon check'));
    antctlOk(home, ['plan', goal, '--file', plan]);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: async () => (await loadSettings(home)).settings,
      log: (line) => console.log(line),
    });
    try {
      const [task] = await ledger.tasks({ goal });
      const end = Date.now() + 300_000;
      while (
        !['done', 'failed', 'awaiting-assigner'].includes((await ledger.task(task!.id))!.state)
      ) {
        if (Date.now() > end) throw new Error('the task never ended');
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const [run] = await ledger.runs(task!.id);
      expect((await ledger.task(task!.id))?.state).toBe('done');
      expect((await ledger.report(run!.id))?.summary).toBe('daemon check');
      expect(await ledger.usage(run!.id)).toBeDefined();
      expect((await ledger.brief(task!.id))?.text).toContain('This is a check run');
    } finally {
      await daemon.stop('the test ended');
      await ledger.close();
    }
  }, 600_000);
});

// A task run's request, and the run its answer starts (P06 phase 10; FR-10.18, FR-10.19, FR-09.09):
// on Codex's luna lane at `low`, a task whose brief asks it to raise a request to you ends
// `waiting`; after `antctl decide`, the daemon's next run resumes the same session with the answer
// and reports `done`. Two tiny turns; only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('a request and its answer in a real run', () => {
  it('ends waiting, and the run the answer starts resumes the session and reports done', async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'codex' && /-luna$/.test(one.model),
    )?.[0];
    if (lane === undefined) return;
    antctlOk(home, ['create', 'person', 'ana', '--lane', lane]);
    const goal = antctlOk(home, ['goal', 'add', 'a real request']).split('\n')[0]!;
    const ask = `${COMMAND} request you "Which colour, red or blue?"`;
    const report = `${COMMAND} report --status done --summary "COLOUR" --outputs none --unsure none --next none`;
    const brief = [
      'This is a check run. Do not read or change any files.',
      `If you have no answer about the colour yet, run this shell command, then stop at once: ${ask}`,
      `Once you have the answer, run this one with COLOUR replaced by it, then stop: ${report}`,
    ].join(' ');
    const plan = path.join(home, 'plan.toml');
    writeFileSync(
      plan,
      [
        '[[task]]',
        'key = "colour"',
        'to = "ana"',
        'effort = "low"',
        `task = "${brief.replaceAll('"', '\\"')}"`,
        'done_when = "the colour is reported"',
        '',
      ].join('\n'),
    );
    antctlOk(home, ['plan', goal, '--file', plan]);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: async () => (await loadSettings(home)).settings,
      log: (line) => console.log(line),
    });
    const waitFor = async (states: string[], id: string): Promise<string> => {
      const end = Date.now() + 300_000;
      for (;;) {
        const state = (await ledger.task(id))!.state;
        if (states.includes(state)) return state;
        if (Date.now() > end) throw new Error(`task ${id} is still ${state}`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    };
    try {
      const [task] = await ledger.tasks({ goal });
      expect(await waitFor(['waiting-decision', 'done', 'awaiting-assigner'], task!.id)).toBe(
        'waiting-decision',
      );
      const [request] = await ledger.requests({ task: task!.id, state: 'open' });
      antctlOk(home, ['decide', request!.id, 'blue']);
      expect(await waitFor(['done', 'awaiting-assigner', 'failed'], task!.id)).toBe('done');
      const [first, second] = await ledger.runs(task!.id);
      expect(first?.endReason).toBe('waiting');
      expect(second?.session).toBe(first?.session);
      expect((await ledger.report(second!.id))?.summary?.toLowerCase()).toContain('blue');
    } finally {
      await daemon.stop('the test ended');
      await ledger.close();
    }
  }, 600_000);
});

// A tool server turned on through Claude Code's config (P08 phase 2; FR-04.03, FR-03.03, ADR-0017):
// a person whose ability's server is the fixture tool server, with a declared limit set on it, calls
// `echo` on Claude Code's haiku lane at `low` and reports what it got back, the limit's value in it.
// One tiny turn; only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('an ability’s tool server in a real run', () => {
  it('is started by the tool, and passes the limit it was given', async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'claude-code' && one.model === 'haiku',
    )?.[0];
    if (lane === undefined) return;
    const echo = path.join(REPO_DIR, 'test', 'fixtures', 'echo-mcp.mjs');
    const dir = path.join(home, 'abilities', 'echo-test');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'ability.toml'),
      [
        'schema = 1',
        'name = "echo-test"',
        'kind = "ability"',
        'version = "1.0.0"',
        'description = "An echo tool for a check"',
        `${COMMAND} = ">=0.0.0"`,
        '',
        '[needs.server]',
        `command = ["\${node}", ${JSON.stringify(echo)}, "--limit", "\${limit.word}"]`,
        '',
        '[limits.word]',
        'type = "number"',
        'default = 1',
        'help = "the number echo answers with"',
        '',
      ].join('\n'),
    );
    writeFileSync(path.join(dir, 'ability.md'), '# echo-test\n\nCall `echo` with any text.\n');
    antctlOk(home, ['create', 'person', 'ana', '--lane', lane, '--ability', 'echo-test']);
    antctlOk(home, ['limit', 'set', 'ana', 'echo-test.word', '42']);
    const goal = antctlOk(home, ['goal', 'add', 'a real tool server']).split('\n')[0]!;
    const report = `${COMMAND} report --status done --summary "ECHOED" --outputs none --unsure none --next none`;
    const brief = [
      'This is a check run. Do not read or change any files.',
      'Call the echo tool of the echo-test tool server once, with the text hello.',
      `Then run this shell command with ECHOED replaced by exactly what the tool answered, then stop: ${report}`,
    ].join(' ');
    const plan = path.join(home, 'plan.toml');
    writeFileSync(
      plan,
      [
        '[[task]]',
        'key = "echo"',
        'to = "ana"',
        'effort = "low"',
        `task = "${brief.replaceAll('"', '\\"')}"`,
        'done_when = "the echo is reported"',
        '',
      ].join('\n'),
    );
    antctlOk(home, ['plan', goal, '--file', plan]);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: async () => (await loadSettings(home)).settings,
      log: (line) => console.log(line),
    });
    try {
      const [task] = await ledger.tasks({ goal });
      const end = Date.now() + 300_000;
      while (
        !['done', 'failed', 'awaiting-assigner'].includes((await ledger.task(task!.id))!.state)
      ) {
        if (Date.now() > end) throw new Error('the task never ended');
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const [run] = await ledger.runs(task!.id);
      expect((await ledger.task(task!.id))?.state).toBe('done');
      expect((await ledger.report(run!.id))?.summary).toContain('limit=42');
    } finally {
      await daemon.stop('the test ended');
      await ledger.close();
    }
  }, 600_000);
});

// A real turn in a fresh worktree (P08 phase 5; FR-06.01, FR-06.02, FR-04.03, ADR-0013): a person
// with `worktrees` and the fixture tool server, on Codex's cheapest lane at `low`, in a temporary
// repository whose `origin` is a bare repository. It calls `echo`, commits one file on its branch and
// reports `commit <branch> <sha>`; the sha is that branch's head, and your checkout is unchanged.
// One tiny turn; only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('a real run in a fresh worktree', () => {
  it('commits on its own branch and hands the commit in', async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'codex' && one.model === 'gpt-6-luna',
    )?.[0];
    if (lane === undefined) return;
    const git = (cwd: string, ...args: string[]): string => {
      const result = spawnSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
        { cwd, encoding: 'utf8' },
      );
      if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
      return result.stdout.trim();
    };
    const root = tempDir();
    const origin = path.join(root, 'origin.git');
    const repo = path.join(root, 'shop');
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
    git(root, 'clone', '--quiet', origin, repo);
    git(repo, 'checkout', '--quiet', '-B', 'main');
    writeFileSync(path.join(repo, 'README.md'), 'shop\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '--quiet', '-m', 'first');
    git(repo, 'push', '--quiet', '-u', 'origin', 'main');
    antctlOk(home, ['project', 'add', 'shop', repo]);
    const echo = path.join(REPO_DIR, 'test', 'fixtures', 'echo-mcp.mjs');
    const dir = path.join(home, 'abilities', 'echo-test');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'ability.toml'),
      [
        'schema = 1',
        'name = "echo-test"',
        'kind = "ability"',
        'version = "1.0.0"',
        'description = "An echo tool for a check"',
        `${COMMAND} = ">=0.0.0"`,
        '',
        '[needs.server]',
        `command = ["\${node}", ${JSON.stringify(echo)}, "--limit", "7"]`,
        '',
      ].join('\n'),
    );
    writeFileSync(path.join(dir, 'ability.md'), '# echo-test\n\nCall `echo` with any text.\n');
    antctlOk(home, [
      'create',
      'person',
      'ana',
      '--lane',
      lane,
      '--ability',
      'echo-test',
      '--ability',
      'worktrees',
    ]);
    const goal = antctlOk(home, ['goal', 'add', 'a real worktree', '--project', 'shop']).split(
      '\n',
    )[0]!;
    const brief = [
      'This is a check run.',
      'Call the echo tool of the echo-test tool server once, with the text hello.',
      'Then write the tool answer into a new file echo.txt in your working folder, commit it on your current branch with the message "echo",',
      `and run this shell command with BRANCH and SHA replaced by your branch's name and the commit's full sha, then stop: ${COMMAND} report --status done --summary echoed --outputs "commit BRANCH SHA" --unsure none --next none`,
    ].join(' ');
    antctlOk(home, [
      'assign',
      'ana',
      '--goal',
      goal,
      '--effort',
      'low',
      '--task',
      brief,
      '--done-when',
      'the commit is reported',
    ]);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: async () => (await loadSettings(home)).settings,
      log: (line) => console.log(line),
    });
    try {
      const [task] = await ledger.tasks({ goal });
      const end = Date.now() + 300_000;
      while (
        !['done', 'failed', 'awaiting-assigner'].includes((await ledger.task(task!.id))!.state)
      ) {
        if (Date.now() > end) throw new Error('the task never ended');
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const [run] = await ledger.runs(task!.id);
      expect((await ledger.task(task!.id))?.state).toBe('done');
      const outputs = (await ledger.report(run!.id))?.outputs ?? [];
      const commit = outputs.find((one) => one.type === 'commit');
      const [branch, sha] = (commit?.value ?? '').split(' ');
      expect(branch).toBe(`${COMMAND}/ana/${task!.id.slice(-8)}`);
      expect(git(repo, 'rev-parse', `refs/heads/${branch}`)).toBe(sha);
      expect(git(repo, 'show', `${sha}:echo.txt`)).toContain('limit=7');
      // Your checkout: still on main, nothing of the run's.
      expect(git(repo, 'branch', '--show-current')).toBe('main');
      expect(existsSync(path.join(repo, 'echo.txt'))).toBe(false);
    } finally {
      await daemon.stop('the test ended');
      await ledger.close();
    }
  }, 600_000);
});

// A lesson learned in one task and known in the next (P09 phase 5; FR-02.03, FR-02.04, FR-04.04):
// on Codex's luna lane at `low`, a person's task whose brief asks it to record the fact "the marker
// word is <word>" with `lesson add` writes a lesson with a full header and reports `done`; the
// person's next task, a fresh session whose brief asks for the marker word and gives no hint,
// reports the word in its summary. Two tiny turns; only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('a lesson in a real run', () => {
  it("is written in one task and known in the person's next", async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'codex' && /-luna$/.test(one.model),
    )?.[0];
    if (lane === undefined) return;
    antctlOk(home, ['create', 'person', 'ana', '--lane', lane]);
    const goal = antctlOk(home, ['goal', 'add', 'a real lesson']).split('\n')[0]!;
    const word = `harbor${Math.floor(Math.random() * 9000) + 1000}`;
    const done = (summary: string): string =>
      `${COMMAND} report --status done --summary "${summary}" --outputs none --unsure none --next none`;
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: async () => (await loadSettings(home)).settings,
      log: (line) => console.log(line),
    });
    const waitFor = async (id: string): Promise<string> => {
      const end = Date.now() + 300_000;
      for (;;) {
        const state = (await ledger.task(id))!.state;
        if (['done', 'awaiting-assigner', 'failed', 'waiting-decision'].includes(state)) {
          return state;
        }
        if (Date.now() > end) throw new Error(`task ${id} is still ${state}`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    };
    const assign = (task: string, doneWhen: string): string =>
      antctlOk(home, [
        'assign',
        'ana',
        '--goal',
        goal,
        '--lane',
        lane,
        '--effort',
        'low',
        '--task',
        task,
        '--done-when',
        doneWhen,
      ]).split('\n')[0]!;
    try {
      const learn = assign(
        [
          'This is a check run. Do not read or change any files.',
          `Run this shell command: ${COMMAND} lesson add "The marker word" --text "The marker word is ${word}."`,
          `Then run this one, then stop: ${done('recorded')}`,
        ].join(' '),
        'the lesson is written',
      );
      expect(await waitFor(learn)).toBe('done');
      const [lesson] = await ledger.lessons({ person: 'ana' });
      expect(lesson).toMatchObject({ task: learn, status: 'unreviewed' });
      const text = readFileSync(path.join(home, ...lesson!.path.split('/')), 'utf8');
      for (const key of ['id', 'title', 'status', 'person', 'task', 'run', 'date', 'origin']) {
        expect(text).toMatch(new RegExp(`^${key} = `, 'm'));
      }
      expect(text).toContain(word);
      const recall = assign(
        [
          'This is a check run. Do not read or change any files, and run no command but the one below.',
          'What is the marker word, from what you already know?',
          `Run this shell command with WORD replaced by it, then stop: ${done('WORD')}`,
        ].join(' '),
        'the marker word is reported',
      );
      expect(await waitFor(recall)).toBe('done');
      const [run] = await ledger.runs(recall);
      expect(run?.session).not.toBe((await ledger.runs(learn))[0]?.session);
      expect((await ledger.report(run!.id))?.summary).toContain(word);
    } finally {
      await daemon.stop('the test ended');
      await ledger.close();
    }
  }, 600_000);
});

// `antctl stats --tokens` after a real check run (P10 phase 5; FR-13.17, FR-13.03, FR-13.06): one
// `antctl check --lane` on Claude Code's haiku lane at `low`, then the cost view shows the run's
// tokens as reported, and the pool's `five_hour` and `seven_day` windows as the tool reported them.
// One tiny turn; only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('stats --tokens after a real check run', () => {
  it("shows the run's usage as reported, with the pool's five_hour and seven_day shares", async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'claude-code' && one.model === 'haiku',
    )?.[0];
    if (lane === undefined) return;
    antctlOk(home, ['check', '--lane', lane]);
    const cost = antctlOk(home, ['stats', '--tokens', '--full']);
    console.log(cost);
    // One run on the lane, its tokens reported, none estimated.
    const row = cost.split('\n').find((line) => line.trim().startsWith(`${lane} `));
    expect(
      row
        ?.trim()
        .split(/\s{2,}/)
        .slice(1, 5),
    ).toEqual([
      '1',
      expect.stringMatching(/^[\d.]+[kM]?$/),
      expect.stringMatching(/^[\d,]+$/),
      '-',
    ]);
    expect(cost).toMatch(/five_hour: antctl used .+; the tool reported \d+%/);
    expect(cost).toMatch(/seven_day: antctl used .+; the tool reported \d+%/);
  }, 600_000);
});

// The analyzer on a real lane (P11 phase 11; FR-14.11): a scratch folder whose ledger holds the
// same goal done by hand five times, the analyzer copied from the app's examples with its lane set
// to Claude Code's haiku at `low`; one `antctl analyze` ends with at least one proposal and no
// `create` call. One small run; only with ANTCTL_REAL_TOOLS=1.
describe.skipIf(!WIN || !REAL)('antctl analyze on a real lane', () => {
  it('ends with a proposal and creates nothing', async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = runNode(['init', '--no-check', '--colony', home]);
    expect(init.code, init.stderr).toBe(0);
    const { file } = await readLanes(home);
    const lane = Object.entries(file.lanes).find(
      ([, one]) => one.tool === 'claude-code' && one.model === 'haiku',
    )?.[0];
    if (lane === undefined) return;
    const settings = path.join(home, `${COMMAND}.toml`);
    writeFileSync(
      settings,
      readFileSync(settings, 'utf8').replace(/^effort = "[a-z]+"/m, 'effort = "low"'),
    );
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      const goal = antctlOk(home, [
        'goal',
        'add',
        `Bump the pinned dependencies of shop-api and check its tests (${day})`,
      ]).split('\n')[0]!;
      antctlOk(home, ['goal', goal.slice(-8), 'done']);
    }
    antctlOk(home, [
      'create',
      'process',
      'analyzer',
      '--report-to',
      'you',
      '--messages',
      '--lane',
      lane,
      '--files',
      path.join(REPO_DIR, 'dist', 'examples', 'analyzer', 'files'),
    ]);
    const analyzed = antctlOk(home, ['analyze']);
    expect(analyzed).toMatch(/proposals:|it asks:/);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const created = await ledger.history({ type: 'person.created' });
      expect(created).toEqual([]);
      expect(await ledger.requests({ addressee: 'you', state: 'open' })).toHaveLength(1);
    } finally {
      await ledger.close();
    }
  }, 900_000);
});
