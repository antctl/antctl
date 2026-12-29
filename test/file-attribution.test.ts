// P05 phase 8: file history knows who changed a file (FR-12.10, FR-12.11, FR-01.11; ADR-0018 §1,
// ADR-0029 §3): the `outside` origin, the writes each adapter reads from a turn's output, a run's
// change only when its action list shows the write (shared when two runs' do), any other change
// `outside` with the runs live while it was made, and whether a file is your text or learned.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DetectPlanSchema, type ParsedTurn, type TurnOutput } from '../src/adapters/contract.js';
import { coreCaller, localCaller, resolveCaller, type RunIdentity } from '../src/cli/caller.js';
import { recordFolder } from '../src/history/recorder.js';
import { coversFile, folderWrites, withCommandWrites } from '../src/history/writes.js';
import { callChecked, ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { MIGRATIONS_DIR } from '../src/ledger/db.js';
import { NO_DISK_WAIT_ENV } from '../src/name.js';
import { FILE_CHANGED, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { PipeServer } from '../src/pipe/server.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { resolveProgram } from '../src/proc/resolve.js';
import { runTask } from '../src/runs/runner.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

// Keeps the full disk wait: it is about what was written before what, to the millisecond.
delete process.env[NO_DISK_WAIT_ENV];

const FIXTURES = path.join(REPO_DIR, 'test', 'fixtures', 'runs');
const out = (name: string): TurnOutput => ({
  stdout: readFileSync(path.join(FIXTURES, name), 'utf8'),
  stderr: '',
  code: 0,
  signal: null,
  timedOut: false,
});
/** A turn's writes as the app keeps them: the adapter's, and those its commands show. */
const writesOf = (turn: ParsedTurn): string[] =>
  turn.actions.map(withCommandWrites).flatMap((a) => a.writes ?? []);

describe("each adapter reads a turn's writes (P05 point 0.14)", () => {
  // Claude Code's and Codex's are recorded from one real turn each (on Windows: Codex writes
  // through PowerShell and cmd); OpenCode's and the Antigravity CLI's are built from the event
  // shapes of their recorded turns, with their write tools' names and parameters.
  const notes = (tool: string): string =>
    `C:\\Users\\me\\AppData\\Local\\Temp\\antctl-trials\\${tool}\\notes.txt`;

  it('Claude Code: Write, Edit and a Bash redirection', () => {
    const turn = claude.parseTurn(out('claude-code-edit.jsonl'));
    expect(writesOf(turn)).toEqual([notes('claude-code'), notes('claude-code'), 'log.txt']);
    const kept = turn.actions.map(withCommandWrites);
    expect(kept.some((a) => 'command' in a)).toBe(false);
    expect(kept.filter((a) => a.writes).map((a) => a.kind)).toEqual(['tool', 'tool', 'command']);
  });

  it("Codex: PowerShell's Set-Content, piped too, and cmd's redirection", () => {
    const turn = codex.parseTurn(out('codex-edit.jsonl'));
    expect(writesOf(turn)).toEqual(['notes.txt', 'notes.txt', 'log.txt']);
  });

  it('Codex: its own patch tool, as a file_change item', () => {
    const line = JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_5',
        type: 'file_change',
        changes: [
          { path: '/work/a.md', kind: 'add' },
          { path: '/work/b.md', kind: 'delete' },
        ],
        status: 'completed',
      },
    });
    const turn = codex.parseTurn({ ...out('codex-edit.jsonl'), stdout: `${line}\n` });
    expect(turn.actions).toEqual([
      {
        kind: 'tool',
        text: 'file_change: add /work/a.md, delete /work/b.md',
        ok: true,
        writes: ['/work/a.md', '/work/b.md'],
      },
    ]);
  });

  it('OpenCode: write, edit and a shell redirection', () => {
    const turn = opencode.parseTurn(out('opencode-edit.jsonl'));
    expect(writesOf(turn)).toEqual([notes('opencode'), notes('opencode'), 'log.txt']);
  });

  it('the Antigravity CLI: write_to_file, replace_file_content and run_command', () => {
    const turn = antigravity.parseTurn(out('antigravity-edit.jsonl'));
    expect(writesOf(turn)).toEqual([notes('antigravity'), notes('antigravity'), 'log.txt']);
  });

  it('reads the commands that write, and leaves out the ones that only read', () => {
    const commands: [string, string[]][] = [
      ['echo hi > a.md', ['a.md']],
      ['echo hi >> "my notes.md" 2>&1', ['my notes.md']],
      ['cat a.md > /dev/null; ls -la', []],
      ['git status && grep -r x .', []],
      ["bash -lc 'printf x | tee -a log.md out.md'", ['log.md', 'out.md']],
      ['rm -rf knowledge/old && touch knowledge/new.md', ['knowledge/old', 'knowledge/new.md']],
      ['mv a.md b.md', ['a.md', 'b.md']],
      ['cp -r src/a.md dest/a.md', ['dest/a.md']],
      ["sed -i 's/a/b/' rules.md", ['rules.md']],
      ['powershell -Command "Remove-Item -Recurse -Force memory\\old"', ['memory\\old']],
      ['"pwsh.exe" -c "Get-Content a.md | Out-File b.md"', ['b.md']],
      ['pwsh -c "New-Item -ItemType File -Path c.md"', ['c.md']],
      ['pwsh -c "Move-Item -Path a.md -Destination d.md"', ['a.md', 'd.md']],
    ];
    for (const [command, writes] of commands) {
      const line = JSON.stringify({
        type: 'item.completed',
        item: { id: 'i', type: 'command_execution', command, exit_code: 0, status: 'completed' },
      });
      const turn = codex.parseTurn({ ...out('codex-edit.jsonl'), stdout: `${line}\n` });
      expect(writesOf(turn).sort(), command).toEqual([...writes].sort());
    }
  });
});

describe('writes as paths in your colony', () => {
  it('resolves them from the working folder and leaves out the ones outside your colony', () => {
    const home = path.join(tempDir(), 'fleet');
    const work = path.join(home, 'runs', 'r1', 'work');
    const writes = folderWrites(
      [
        path.join(home, 'knowledge', 'a.md'),
        '../../../rules.md',
        'scratch.txt',
        path.join(tempDir(), 'elsewhere.md'),
        '',
      ],
      work,
      home,
    );
    expect(writes).toEqual(['knowledge/a.md', 'rules.md', 'runs/r1/work/scratch.txt']);
    expect(coversFile('knowledge', 'knowledge/a.md')).toBe(true);
    expect(coversFile('knowledge/a.md', 'knowledge/a.md')).toBe(true);
    expect(coversFile('know', 'knowledge/a.md')).toBe(false);
  });
});

async function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

/** A live run of a test task, as the runner starts one, with no turn yet. */
async function liveRun(ledger: Ledger, lane = 'fake/edit'): Promise<string> {
  const task = await ledger.as(resolveCaller({})).createTask({ kind: 'check', title: 'w', lane });
  const run = await ledger.startRun({
    task: task.id,
    kind: 'check',
    lane,
    why: 'test',
    effort: 'low',
  });
  return run.id;
}

/** A turn's row as the runner writes it at the turn's end, with the files its actions show. */
async function turnRow(ledger: Ledger, run: string, writes: string[]): Promise<void> {
  const row = await ledger.run(run);
  await ledger.append({
    type: 'run.turn',
    body: {
      run,
      task: row!.task,
      turn: 1,
      started_at: new Date(Date.now() - 1000).toISOString(),
      ms: 1000,
      actions: writes.length,
      writes,
      refusals: [],
    },
  });
}

function put(home: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  writeFileSync(path.join(home, file), text);
}

/** The latest change of `file`: its actor, origin and body. */
async function lastChange(ledger: Ledger, file: string) {
  const rows = await ledger.fileChanges(file);
  const row = rows.at(-1)!;
  return { actor: row.actor, origin: row.origin, body: row.body as Record<string, unknown> };
}

describe('changes no run accounts for (FR-12.11)', () => {
  it('a hand edit while no run is live is outside, and your text', async () => {
    const home = await folder();
    put(home, 'rules.md', 'by hand\n');
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'rules.md')).toMatchObject({
        actor: 'outside',
        origin: 'outside',
        body: { runs_live: [] },
      });
      expect(await ledger.fileAuthor('rules.md')).toMatchObject({
        text: 'yours',
        actor: 'outside',
      });
    } finally {
      await ledger.close();
    }
    const shown = await cli(home, ['history', 'rules.md']);
    expect(shown.stdout).toMatch(/outside\s+created/);
    expect(shown.stdout).not.toMatch(/learned/);
  });

  it('a hand edit while a run is live is outside, learned, and not pinned to that run', async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const run = await liveRun(ledger);
      put(home, 'rules.md', 'by hand, while a run works\n');
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'rules.md')).toMatchObject({
        actor: 'outside',
        origin: 'outside',
        body: { runs_live: [run] },
      });
      expect((await ledger.fileAuthor('rules.md'))?.text).toBe('learned');
      // Once it ended, a later hand edit is yours again.
      await ledger.endRun(run, { reason: 'interrupted', task: 'awaiting-assigner' });
      await recordFolder(ledger, home);
      // Not in the same millisecond as the run's end.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await recordFolder(ledger, home);
      put(home, 'rules.md', 'by hand, later\n');
      await recordFolder(ledger, home);
      expect((await ledger.fileAuthor('rules.md'))?.text).toBe('yours');
      const shown = await cli(home, ['history', 'rules.md']);
      expect(shown.stdout).toMatch(new RegExp(`while run:${run} live: learned`));
    } finally {
      await ledger.close();
    }
  });

  it('a change made by an antctl command from your terminal is local, and your text', async () => {
    const home = await folder();
    expect((await cli(home, ['project', 'add', 'web', tempDir()])).code).toBe(0);
    const ledger = await core(home);
    try {
      expect(await lastChange(ledger, 'team/projects/web/rules.md')).toMatchObject({
        actor: 'local',
        origin: 'local',
      });
      expect((await ledger.fileAuthor('team/projects/web/rules.md'))?.text).toBe('yours');
    } finally {
      await ledger.close();
    }
  });

  it("a desk run live doesn't keep a hand edit from being yours", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      await ledger.startRun({ kind: 'desk', lane: 'fake/edit', why: 'test', effort: 'low' });
      put(home, 'rules.md', 'by hand, beside my desk\n');
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'rules.md')).toMatchObject({ body: { runs_live: [] } });
      expect((await ledger.fileAuthor('rules.md'))?.text).toBe('yours');
    } finally {
      await ledger.close();
    }
  });
});

/**
 * An agent's process that isn't above the test's own calls. With this process's pid instead, a call
 * made here is rightly the run's when the process is as young as the turn (on a fast machine).
 */
const NO_PROCESS = 2 ** 30;

/**
 * A wake run of ana's with its first turn going since `since`, and a ledger opened as a call from
 * inside it (its token), as an `antctl` command the agent runs mid-turn opens one.
 */
async function turnGoing(
  ledger: Ledger,
  home: string,
  since = Date.now(),
  pid = process.pid,
): Promise<{ run: string; asRun: Ledger }> {
  const started = await ledger.startRun({
    kind: 'wake',
    lane: 'fake/edit',
    why: 'test',
    effort: 'low',
    agent: 'person:ana',
  });
  await ledger.recordProcess(started.id, 1, { pid, startedAt: since });
  const identity: RunIdentity = {
    run: started.id,
    task: null,
    runKind: 'wake',
    turn: 1,
    agent: 'person:ana',
  };
  const { token } = await tokenForTurn(ledger, identity);
  const asRun = await openLedger(ledgerFile(home), {
    caller: resolveCaller({ [RUN_TOKEN_ENV]: token }),
  });
  return { run: started.id, asRun };
}

describe('changes found mid-turn (P12 phase 11; FR-12.10, FR-12.11, FR-04.21; ADR-0029 point 3)', () => {
  it("a run's own call that records its folder mid-turn counts what its turn changed as the run's", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const { run, asRun } = await turnGoing(ledger, home, Date.now() - 1000);
      try {
        put(home, 'views/fleet/view.toml', 'written by the run, before it calls status\n');
        await recordFolder(asRun, home);
      } finally {
        await asRun.close();
      }
      expect(await lastChange(ledger, 'views/fleet/view.toml')).toMatchObject({
        actor: `run:${run}`,
        origin: 'agent',
        body: { runs: [run] },
      });
      expect(await ledger.fileAuthor('views/fleet/view.toml')).toMatchObject({
        text: 'learned',
        runs: [run],
      });
    } finally {
      await ledger.close();
    }
  });

  it('but not a change from before its turn began, nor one made while another run was live', async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      put(home, 'rules.md', 'by hand, before the turn\n');
      await new Promise((resolve) => setTimeout(resolve, 50));
      const { run, asRun } = await turnGoing(ledger, home, Date.now());
      const other = await liveRun(ledger);
      try {
        put(home, 'knowledge/both.md', 'either run could have written this\n');
        await recordFolder(asRun, home);
      } finally {
        await asRun.close();
      }
      expect(await lastChange(ledger, 'rules.md')).toMatchObject({
        actor: 'outside',
        body: { runs_live: [run, other] },
      });
      expect(await lastChange(ledger, 'knowledge/both.md')).toMatchObject({
        actor: 'outside',
        body: { runs_live: [run, other] },
      });
    } finally {
      await ledger.close();
    }
  });

  it('your own change while a run is live still counts as yours', async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const { asRun } = await turnGoing(ledger, home, Date.now() - 1000, NO_PROCESS);
      try {
        // Made through antctl from outside every run, while ana's turn goes on.
        expect((await cli(home, ['project', 'add', 'web', tempDir()])).code).toBe(0);
        // The run's own call records the folder next: it finds nothing of yours to take.
        await recordFolder(asRun, home);
      } finally {
        await asRun.close();
      }
      expect(await lastChange(ledger, 'team/projects/web/rules.md')).toMatchObject({
        actor: 'local',
        origin: 'local',
      });
      expect((await ledger.fileAuthor('team/projects/web/rules.md'))?.text).toBe('yours');
      // A main session acts as you: its call recording a change takes nothing for its run.
      const desk = await ledger.startRun({
        kind: 'desk',
        lane: 'fake/edit',
        why: 'test',
        effort: 'low',
      });
      const { token } = await tokenForTurn(ledger, {
        run: desk.id,
        task: null,
        runKind: 'desk',
        turn: 1,
      });
      const asDesk = await openLedger(ledgerFile(home), {
        caller: resolveCaller({ [RUN_TOKEN_ENV]: token }),
      });
      try {
        put(home, 'views/inbox/view.toml', 'from my main session\n');
        await recordFolder(asDesk, home);
      } finally {
        await asDesk.close();
      }
      const change = await lastChange(ledger, 'views/inbox/view.toml');
      expect(change.actor).toBe('outside');
      expect(change.body.runs).toBeUndefined();
    } finally {
      await ledger.close();
    }
  });

  it("a change recorded mid-turn by anyone else is claimed once the turn's action list shows the write", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const run = await liveRun(ledger);
      put(home, 'views/fleet/view.toml', 'by the run\n');
      put(home, 'knowledge/hand.md', 'by hand meanwhile\n');
      // The daemon's cycle, or a console, records it while the turn goes on.
      await recordFolder(ledger, home);
      const found = await ledger.fileChanges('views/fleet/view.toml');
      expect(found.at(-1)).toMatchObject({ actor: 'outside' });
      // The turn ends; its action list shows the view written, not the hand edit.
      await turnRow(ledger, run, ['views/fleet/view.toml']);
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'views/fleet/view.toml')).toMatchObject({
        actor: `run:${run}`,
        origin: 'agent',
        body: { runs: [run], claims: found.at(-1)!.seq, change: 'changed' },
      });
      expect(await ledger.fileAuthor('views/fleet/view.toml')).toMatchObject({ runs: [run] });
      expect(await lastChange(ledger, 'knowledge/hand.md')).toMatchObject({ actor: 'outside' });
      // Claimed once: another look records nothing more.
      await recordFolder(ledger, home);
      expect(await ledger.fileChanges('views/fleet/view.toml')).toHaveLength(found.length + 1);
      const shown = await cli(home, ['history', 'views/fleet/view.toml']);
      expect(shown.stdout).toContain(
        `claims #${found.at(-1)!.seq}: its action list shows the write`,
      );
    } finally {
      await ledger.close();
    }
  });
});

describe("a run's changes (FR-12.10)", () => {
  it("is the run's when its turn's actions show the write, outside when they don't", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const run = await liveRun(ledger);
      put(home, 'knowledge/shown.md', 'by the run\n');
      put(home, 'knowledge/other.md', 'also changed, but not shown\n');
      await turnRow(ledger, run, ['knowledge/shown.md']);
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'knowledge/shown.md')).toMatchObject({
        actor: `run:${run}`,
        origin: 'agent',
        body: { runs: [run] },
      });
      expect(await lastChange(ledger, 'knowledge/other.md')).toMatchObject({
        actor: 'outside',
        body: { runs_live: [run] },
      });
      expect((await ledger.fileAuthor('knowledge/shown.md'))?.text).toBe('learned');
    } finally {
      await ledger.close();
    }
  });

  it("is shared when two runs' action lists both show it", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const first = await liveRun(ledger);
      const second = await liveRun(ledger);
      put(home, 'knowledge/both.md', 'by two runs\n');
      await turnRow(ledger, first, ['knowledge/both.md']);
      await turnRow(ledger, second, ['knowledge']);
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'knowledge/both.md')).toMatchObject({
        actor: `run:${first}`,
        body: { runs: [first, second], shared: true },
      });
      const shown = await cli(home, ['history', 'knowledge/both.md']);
      expect(shown.stdout).toContain(`shared by run:${first}, run:${second}`);
    } finally {
      await ledger.close();
    }
  });

  it("doesn't take a turn that ended before the file's last recorded version", async () => {
    const home = await folder();
    const ledger = await core(home);
    try {
      const run = await liveRun(ledger);
      await turnRow(ledger, run, ['rules.md']);
      await recordFolder(ledger, home);
      await new Promise((resolve) => setTimeout(resolve, 20));
      put(home, 'rules.md', 'by hand, after the turn\n');
      await recordFolder(ledger, home);
      expect(await lastChange(ledger, 'rules.md')).toMatchObject({
        actor: 'outside',
        body: { runs_live: [run] },
      });
    } finally {
      await ledger.close();
    }
  });

  it('records the files a run writes through antctl as that run', async () => {
    const home = await folder();
    const ledger = await core(home);
    let run: string;
    let env: NodeJS.ProcessEnv;
    try {
      const started = await ledger.startRun({
        kind: 'wake',
        lane: 'fake/edit',
        why: 'test',
        effort: 'low',
        agent: 'person:ana',
      });
      run = started.id;
      const identity: RunIdentity = {
        run,
        task: null,
        runKind: 'wake',
        turn: 1,
        agent: 'person:ana',
      };
      env = { [RUN_TOKEN_ENV]: (await tokenForTurn(ledger, identity)).token };
    } finally {
      await ledger.close();
    }
    // ana must exist to create anything; you create her first.
    appendLane(home);
    expect((await cli(home, ['create', 'person', 'ana', '--lane', 'fake/edit'])).code).toBe(0);
    const made = await cli(home, ['create', 'person', 'bo', '--lane', 'fake/edit'], env);
    expect(made.code, made.stderr).toBe(0);
    const again = await core(home);
    try {
      expect(await lastChange(again, 'persons/bo/person.md')).toMatchObject({
        actor: `run:${run}`,
        origin: 'agent',
        body: { runs: [run] },
      });
    } finally {
      await again.close();
    }
  });
});

function appendLane(home: string): void {
  const file = path.join(home, 'lanes.toml');
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}\n[lanes."fake/edit"]\ntool = "fake"\nmodel = "edit"\nvendor = "fakeco"\npool = "fake-plan"\ntier = "cheap"\n`,
  );
}

describe("the runner records each turn's changes (P05 point 0.14)", () => {
  const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
  afterEach(async () => {
    for (const { ledger, host, pipe } of open.splice(0)) {
      await pipe.stop();
      await host.stop();
      await ledger.close();
    }
  });

  it("takes a fake run's edit its actions show as the run's, and one they don't as outside", async () => {
    const home = await folder();
    addFakeTool(home);
    put(home, 'knowledge/before.md', 'mine, from before the run\n');
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    open.push({ ledger, host, pipe });
    const part = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
    const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
    const task = await ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: 'check fake/edit', lane: 'fake/edit' });
    const outcome = await runTask(
      {
        home,
        homedir: homedir(),
        env: process.env,
        settings: {
          ...DEFAULT_SETTINGS,
          runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 10_000, startTimeoutMs: 5_000 },
        },
        ledger,
        host,
        receiver: pipe,
      },
      {
        task,
        kind: 'check',
        lane: { name: 'fake/edit', tool: 'fake', model: 'edit', pool: 'fake-plan' },
        part,
        program: resolveProgram(plan.program, process.env)!,
        why: 'a test',
        prompt: 'Hand in your report.',
        context: 'You are on a check run.\n',
        goal: 'check',
      },
    );
    expect(outcome.reason).toBe('report');
    const run = outcome.run.id;
    const [turn] = await ledger.history({ type: 'run.turn' });
    expect((turn!.body as { writes: string[] }).writes).toEqual(['knowledge/shown.md']);
    // Your file from before the run was recorded as the turn started, as yours.
    expect(await lastChange(ledger, 'knowledge/before.md')).toMatchObject({
      actor: 'outside',
      body: { runs_live: [] },
    });
    expect(await lastChange(ledger, 'knowledge/shown.md')).toMatchObject({
      actor: `run:${run}`,
      origin: 'agent',
    });
    expect(await lastChange(ledger, 'knowledge/hidden.md')).toMatchObject({
      actor: 'outside',
      body: { runs_live: [run] },
    });
    expect((await ledger.fileAuthor('knowledge/before.md'))?.text).toBe('yours');
    expect((await ledger.fileAuthor('knowledge/shown.md'))?.text).toBe('learned');
    expect((await ledger.fileAuthor('knowledge/hidden.md'))?.text).toBe('learned');
  });
});

describe('the outside origin joins history (migration 0010)', () => {
  it('keeps the rows written before with their origin and checksums', async () => {
    const home = await folder();
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(`${ledgerFile(home)}${suffix}`, { force: true });
    const older = path.join(tempDir(), 'migrations');
    mkdirSync(older);
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f < '0010')) {
      cpSync(path.join(MIGRATIONS_DIR, file), path.join(older, file));
    }
    const before = await openLedger(ledgerFile(home), {
      caller: coreCaller(),
      create: true,
      migrationsDir: older,
    });
    try {
      // A change of yours, as a command wrote it before the migration.
      put(home, 'rules.md', 'before the migration\n');
      await before
        .as(localCaller())
        .recordFiles([{ path: 'rules.md', hash: 'a'.repeat(64), text: 'before the migration\n' }]);
    } finally {
      await before.close();
    }
    const after = await core(home);
    try {
      const rows = await after.history({ type: FILE_CHANGED });
      expect(rows.map((row) => `${row.actor} ${row.origin}`)).toEqual(['local local']);
      expect((await after.verify({ full: true })).ok).toBe(true);
      expect((await after.fileAuthor((rows[0]!.body as { path: string }).path))?.text).toBe(
        'yours',
      );
      put(home, 'rules.md', 'after the migration\n');
      await recordFolder(after, home);
      expect(await lastChange(after, 'rules.md')).toMatchObject({ origin: 'outside' });
    } finally {
      await after.close();
    }
  });
});
