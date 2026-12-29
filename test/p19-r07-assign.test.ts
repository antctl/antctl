// P19 points 3, 8 and 13 (docs/plans/P19-r07-fixes.md): `antctl assign "<job>"` with plain text
// (FR-09.33), the "Start here" lines of `--help` that run as written (FR-09.33, FR-15.30), the line on
// what agents can reach (FR-07.14: first run, the first assign, the main session's header, doctor), and
// `assign` starting the daemon through the io's hook (FR-09.33, FR-11.08).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REACH_LINE, SETTINGS_LINE } from '../src/agents/reach.js';
import { readPickFacts } from '../src/lanes/pick.js';
import { checkCredentials } from '../src/doctor/credentials.js';
import { main } from '../src/cli/main.js';
import type { Context } from '../src/cli/context.js';
import { NO_AUTO_DAEMON_ENV } from '../src/name.js';
import { noStore } from './fake-store.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { runNode, tempDir } from './helpers.js';
import { cli, projectFolder } from './work-helpers.js';

/** `assign`'s `--json` result as these tests read it. */
interface Assigned {
  id: string;
  shortId: string;
  lane: string;
  effort: string;
  state: string;
  oneOffGoal: boolean;
  workDir: string;
  task: { owner: string; title: string; goal: string; project: string | null };
  goal: { text: string; oneOff: boolean };
  notes: string[];
}

const assigned = async (home: string, argv: string[]): Promise<Assigned> =>
  JSON.parse(await ok(home, ['assign', ...argv, '--json'])) as Assigned;

describe('antctl assign "<job>" with plain text (FR-09.33, P19 point 3)', () => {
  it('makes a one-off task on a bare lane at low effort, in a one-off goal with the job as its text', async () => {
    const home = await fleet(['ana']);
    const result = await assigned(home, ['sum up notes.md in SUMMARY.md']);
    expect(result).toMatchObject({
      lane: 'claude-code/haiku',
      effort: 'low',
      state: 'queued',
      oneOffGoal: true,
      task: { owner: 'bare:claude-code/haiku', title: 'sum up notes.md in SUMMARY.md' },
      goal: { text: 'sum up notes.md in SUMMARY.md', oneOff: true },
    });
    await withCore(home, async (ledger) => {
      expect(await ledger.goals()).toHaveLength(1);
      expect((await ledger.task(result.id))?.effort).toBe('low');
    });
    // The text form prints the short task id, the model and effort, and the one-time job (P30 point 3).
    const text = await cli(home, ['assign', 'tidy the readme files']);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toMatch(/^task [0-9a-f]{8}: queued/);
    expect(text.stdout).toMatch(
      /the model claude-code\/haiku at low effort \(no person\), given by you/,
    );
    expect(text.stdout).toMatch(
      /a one-time job outside any project: done when the agent reports it's done/,
    );
  });

  it('picks the cheapest lane that is ready', async () => {
    const home = await fleet(['ana']);
    // Only one of the two cheap lanes is ready: it wins.
    await withCore(home, (ledger) =>
      ledger.setLaneStates([
        { lane: 'claude-code/haiku', installed: false, reason: 'a test' },
        { lane: 'codex/luna', installed: true },
      ]),
    );
    expect((await assigned(home, ['summarise the notes folder'])).lane).toBe('codex/luna');
    await withCore(home, (ledger) =>
      ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true }]),
    );
    const both = await assigned(home, ['summarise the other folder']);
    expect(['claude-code/haiku', 'codex/luna']).toContain(both.lane);
    expect(both.effort).toBe('low');
  });

  it('keeps a lane or an effort you give with it', async () => {
    const home = await fleet(['ana']);
    const result = await assigned(home, [
      'summarise the notes folder',
      '--lane',
      'codex/luna',
      '--effort',
      'medium',
    ]);
    expect(result).toMatchObject({ lane: 'codex/luna', effort: 'medium' });
  });

  it('treats a single word that is no person and close to none as the job', async () => {
    const home = await fleet(['ana']);
    const result = await assigned(home, ['summarise']);
    expect(result.task.title).toBe('summarise');
    expect(result.oneOffGoal).toBe(true);
  });

  it('refuses a single word close to a person as a typo, naming the person, and creates nothing', async () => {
    const home = await fleet(['ana', 'bo']);
    const typo = await cli(home, ['assign', 'anna']);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain('there\'s no person "anna"');
    expect(typo.stderr).toContain('did you mean ana?');
    await withCore(home, async (ledger) => {
      expect(await ledger.tasks()).toHaveLength(0);
      expect(await ledger.goals()).toHaveLength(0);
    });
  });

  it('names the model a mistyped one was meant to be, not a tool to add', async () => {
    const home = await fleet(['ana']);
    const job = ['assign', 'sum up the notes folder', '--lane'];
    const typo = await cli(home, [...job, 'claude/haiku']);
    expect(typo.code).not.toBe(0);
    expect(typo.stderr).toContain('did you mean `claude-code/haiku`?');
    expect(typo.stderr).not.toContain('create tool');
    // Nothing like it: it may be a tool that was never added.
    const other = await cli(home, [...job, 'quill/pen']);
    expect(other.stderr).toContain('create tool quill');
  });

  it("with the cheapest lane's vendor not allowed in the project, takes the next lane that passes (P19 point 13)", async () => {
    const home = await fleet(['ana']);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    await ok(home, ['limit', 'set', 'shop', 'allowed_vendors', 'openai']);
    const result = await assigned(home, ['summarise the notes', '--project', 'shop']);
    expect(result.lane).toBe('codex/luna');
    // With no lane the project's vendors allow, the job is refused with the reason, and creates nothing.
    await ok(home, ['project', 'add', 'closed', projectFolder(home, 'closed')]);
    await ok(home, ['limit', 'set', 'closed', 'allowed_vendors', 'nobody']);
    const refused = await cli(home, ['assign', 'summarise more', '--project', 'closed']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('no model can take the job');
    expect(refused.stderr).toContain('may not see the project');
  });

  it('never falls back to a lane that is disabled (P19 point 13)', async () => {
    const home = await fleet(['ana']);
    const lanes = await withCore(home, async (ledger) =>
      Object.keys((await readPickFacts(ledger, home)).lanes.lanes),
    );
    await withCore(home, (ledger) =>
      ledger.setLaneStates(lanes.map((lane) => ({ lane, installed: false, reason: 'a test' }))),
    );
    const refused = await cli(home, ['assign', 'summarise the notes']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('no model can take the job');
  });

  it('a short word one edit from a person is a typo; two edits away is the job (P19 point 13)', async () => {
    const home = await fleet(['max']);
    const typo = await cli(home, ['assign', 'maz']);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain('did you mean max?');
    const job = await assigned(home, ['fix']);
    expect(job.task.title).toBe('fix');
  });

  it('with a person named, still needs --task', async () => {
    const home = await fleet(['ana']);
    const bare = await cli(home, ['assign', 'ana']);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toMatch(/say what the task is/);
  });

  it('with --task, an unknown person is refused and creates nothing', async () => {
    const home = await fleet(['ana', 'bo']);
    const refused = await cli(home, ['assign', 'anna', '--task', 'summarise notes.md']);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("there's no person anna");
    await withCore(home, async (ledger) => {
      expect(await ledger.tasks()).toHaveLength(0);
    });
  });

  // FR-09.33: with `--task`, an unknown person is refused with the closest name.
  it('with --task, the refusal of an unknown person names the closest person', async () => {
    const home = await fleet(['ana', 'bo']);
    const refused = await cli(home, ['assign', 'anna', '--task', 'summarise notes.md']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/\bana\b.*\bana\b|did you mean ana/);
  });
});

describe('the "Start here" lines of --help run as written (FR-09.33, FR-15.30)', () => {
  /** The commands under "Start here" and its example line, as argv without the command name. */
  function startHere(): { shown: string[]; example: string[] } {
    const help = runNode(['--help']);
    expect(help.code).toBe(0);
    const block = /Start here:\n([\s\S]*?)\n\nOptions:/.exec(help.stdout)?.[1] ?? '';
    const lines = block.split('\n').map((line) => line.trim());
    const example = lines.find((line) => line.startsWith('e.g. '))!;
    const shown = lines
      .filter((line) => line.startsWith('antctl'))
      .map((line) => line.split(/ {2,}/)[0]!.replace(/^antctl\s*/, ''));
    const words = (text: string): string[] =>
      [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((one) => one[1] ?? one[2]!);
    return { shown, example: words(example.replace(/^e\.g\. antctl\s*/, '')) };
  }

  it('names the console, assign, status, doctor and guide, and its example is an assign with a job', () => {
    const { shown, example } = startHere();
    expect(shown).toEqual(['', 'assign "<job>"', 'status', 'doctor', 'guide']);
    expect(example[0]).toBe('assign');
    expect(example).toHaveLength(2);
  });

  it('each named command exists and answers; the example makes a task', async () => {
    const { shown, example } = startHere();
    const home = await fleet(['ana']);
    for (const line of shown) {
      const name = line.split(' ')[0]!;
      const target = name === '' ? 'console' : name;
      const help = await cli(home, [target, '--help']);
      expect(help.code, `${target} --help: ${help.stderr}`).toBe(0);
      expect(help.stdout).toContain('Usage: antctl');
    }
    // `status`, `doctor` and `guide` run as written; the console needs a terminal.
    for (const argv of [['status'], ['doctor'], ['guide']]) {
      const out = await cli(home, argv);
      expect(out.code, `${argv[0]}: ${out.stderr}`).toBe(0);
      expect(out.stdout.length).toBeGreaterThan(0);
    }
    // `doctor` marked the lanes whose tools aren't on this machine; one that works takes the job.
    await withCore(home, (ledger) =>
      ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true }]),
    );
    const made = await cli(home, example);
    expect(made.code, made.stderr).toBe(0);
    expect(made.stdout).toMatch(/^task [0-9a-f]{8}: queued\n/);
    await withCore(home, async (ledger) => {
      expect(await ledger.tasks()).toHaveLength(1);
    });
  });
});

describe('assign starts the daemon through the io hook (FR-09.33, P19 point 13)', () => {
  /** `antctl <argv>` with a `startDaemon` hook that counts its calls. */
  async function withHook(home: string, argv: string[], env: NodeJS.ProcessEnv, hook: boolean) {
    let calls = 0;
    let stdout = '';
    let stderr = '';
    const code = await main([...argv, '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env,
      cwd: home,
      homedir: tempDir(),
      credentialStore: noStore,
      ...(hook
        ? {
            startDaemon: (_ctx: Context) => {
              calls++;
              return Promise.resolve();
            },
          }
        : {}),
    });
    return { code, stdout, stderr, calls };
  }

  it('calls the hook once when no daemon runs and the task is queued, and says so', async () => {
    const home = await fleet(['ana']);
    const result = await withHook(home, ['assign', 'ana', '--task', 'tidy up'], {}, true);
    expect(result.code, result.stderr).toBe(0);
    expect(result.calls).toBe(1);
    expect(result.stderr).toContain(
      'started the background helper; it stops after 30 quiet minutes',
    );
    expect(result.stderr).not.toContain("won't start until it does");
  });

  it('reports the daemon as running in --json after starting it', async () => {
    const home = await fleet(['ana']);
    const result = await withHook(home, ['assign', 'ana', '--task', 'tidy up', '--json'], {}, true);
    expect(result.calls).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      daemonRunning: true,
      daemon: { running: true },
    });
  });

  it('does not call it when the hook is unset: the task waits and says how to start one', async () => {
    const home = await fleet(['ana']);
    const result = await withHook(home, ['assign', 'ana', '--task', 'tidy up'], {}, false);
    expect(result.code).toBe(0);
    expect(result.calls).toBe(0);
    expect(result.stderr).toContain("the background helper isn't running");
    expect(result.stderr).toContain('daemon --detach');
  });

  it(`does not call it with ${NO_AUTO_DAEMON_ENV}=1`, async () => {
    const home = await fleet(['ana']);
    const result = await withHook(
      home,
      ['assign', 'ana', '--task', 'tidy up'],
      { [NO_AUTO_DAEMON_ENV]: '1' },
      true,
    );
    expect(result.code).toBe(0);
    expect(result.calls).toBe(0);
    expect(result.stderr).toContain("the background helper isn't running");
  });

  it('calls it when the one that holds the folder is just stopping', async () => {
    const home = await fleet(['ana']);
    await withCore(home, async (ledger) => {
      await ledger.takeLease('daemon');
      const job = withHook(home, ['assign', 'ana', '--task', 'tidy up'], {}, true);
      await vi.waitFor(async () => expect(await ledger.tasks()).toHaveLength(1), 15_000);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await ledger.releaseLease('daemon');
      expect((await job).calls).toBe(1);
    });
  });

  it('is not asked for a daemon that runs already', async () => {
    const home = await fleet(['ana']);
    await withCore(home, (ledger) => ledger.takeLease('daemon'));
    const result = await withHook(home, ['assign', 'ana', '--task', 'tidy up'], {}, true);
    expect(result.code, result.stderr).toBe(0);
    expect(result.calls).toBe(0);
  });
});

describe('what agents can reach is said, never limited (FR-07.14, P19 point 8)', () => {
  it('the first job in a project folder says it once, naming its tool, and the ledger meta records it (P30 point 5)', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    const first = await cli(home, ['assign', 'ana', '--task', 'one', '--project', 'shop']);
    expect(first.stderr).toContain(`note: ${REACH_LINE} (this job runs on Claude Code)`);
    // The tools' own settings are nothing to rely on (P70), and a rule for every agent is offered.
    expect(first.stderr).toContain(SETTINGS_LINE);
    expect(first.stderr).toContain('rule add everyone');
    expect(first.stderr).toMatch(/--tools read, edit or shell/);
    // The plan's size isn't known, so no budget is offered (FR-13.19).
    expect(first.stderr).not.toMatch(/limit set/);
    const second = await cli(home, ['assign', 'ana', '--task', 'two', '--project', 'shop']);
    expect(second.stderr).not.toContain(REACH_LINE);
    await withCore(home, async (ledger) => {
      expect(
        Object.keys(await ledger.meta()).some((key) => key.startsWith('noticed_first_reach_')),
      ).toBe(true);
    });
    // Another colony is its own first time.
    const other = await fleet(['bo']);
    await ok(other, ['project', 'add', 'shop', projectFolder(other, 'shop')]);
    expect(
      (await cli(other, ['assign', 'bo', '--task', 'one', '--project', 'shop'])).stderr,
    ).toContain(REACH_LINE);
  });

  it('init no longer prints the reach note, the first time or after (P30 point 5)', async () => {
    const home = path.join(tempDir(), 'fleet');
    const run = async () => {
      let stdout = '';
      let stderr = '';
      const code = await main(['init', '--colony', home], {
        stdout: (text) => void (stdout += text),
        stderr: (text) => void (stderr += text),
        env: {},
        cwd: tempDir(),
        homedir: tempDir(),
        credentialStore: noStore,
      });
      return { code, stdout, stderr };
    };
    const first = await run();
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).not.toContain(REACH_LINE);
    expect(first.stdout).not.toContain('to narrow it, use');
    // The Node version note is only in doctor.
    expect(first.stdout).not.toMatch(/recommended/);
    const again = await run();
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).not.toContain(REACH_LINE);
  });

  it("doctor keeps the details: the line, and that the tools' own settings don't limit agents", async () => {
    const findings = await checkCredentials(
      {},
      {
        platform: 'win32',
        probe: () => Promise.resolve({ languageMode: 'FullLanguage', policies: {} }),
      },
    );
    const reach = findings.find((one) => one.message.includes(REACH_LINE));
    expect(reach?.level).toBe('note');
    expect(reach?.message).toContain(SETTINGS_LINE);
    const home = await fleet(['ana']);
    // Notes show only with --verbose (P30 point 4).
    expect(await ok(home, ['doctor'])).not.toContain('agents act as you');
    expect(await ok(home, ['doctor', '--verbose'])).toContain('agents act as you');
  });
});

describe('a process and `assign`', () => {
  /** A colony with one person, a task of theirs in a goal, and the process `name`. */
  async function withProcess(name: string, args: string[]) {
    const home = await fleet(['ana']);
    const files = path.join(tempDir(), 'files');
    mkdirSync(files, { recursive: true });
    writeFileSync(path.join(files, 'process.md'), 'Tidy the inbox.\n');
    await ok(home, [
      ...['create', 'process', name, '--report-to', 'you', '--files', files],
      ...['--mode', 'ongoing', '--lane', 'claude-code/haiku', ...args],
    ]);
    const existing = await assigned(home, ['ana', '--task', 'tidy up']);
    return { home, task: existing.id, goal: existing.task.goal };
  }

  const snapshot = (home: string, task: string) =>
    withCore(home, async (ledger) => {
      const one = (await ledger.task(task))!;
      return {
        tasks: (await ledger.tasks()).length,
        goals: (await ledger.goals()).length,
        owner: one.owner,
        state: one.state,
        lane: one.lane,
      };
    });

  /** Every way of giving `name` a task, each refused with `what` and changing nothing. */
  async function refusesEveryForm(
    { home, task, goal }: Awaited<ReturnType<typeof withProcess>>,
    name: string,
    what: string,
    check: (stderr: string) => void,
  ): Promise<void> {
    const before = await snapshot(home, task);
    expect(before).toMatchObject({ tasks: 1, goals: 1, owner: 'person:ana', state: 'queued' });
    for (const to of [name, `process:${name}`]) {
      const forms = [
        ...[[], ['--goal', goal], ['--part-of', task]].flatMap((where) => [
          where,
          [...where, '--task', 'sweep the floor'],
        ]),
        // An existing task's id moves that task, here to another lane too.
        ['--task', task, '--lane', 'codex/luna'],
      ];
      for (const form of forms) {
        const argv = ['assign', to, ...form];
        const refused = await cli(home, argv);
        expect(refused.code, `${argv.join(' ')}: ${refused.stderr}`).toBe(2);
        expect(refused.stderr, argv.join(' ')).toContain(what);
        check(refused.stderr);
        expect(await snapshot(home, task), argv.join(' ')).toEqual(before);
      }
    }
  }

  it('gives a process a job, or its usual one, and the report goes to who asked', async () => {
    for (const args of [['--messages'], ['--schedule', '0 * * * *']]) {
      const { home } = await withProcess('sweep', args);
      const given = await assigned(home, ['sweep', '--task', 'sweep the floor']);
      expect(given).toMatchObject({
        lane: 'claude-code/haiku',
        task: { owner: 'process:sweep', title: 'sweep the floor' },
      });
      await withCore(home, async (ledger) => {
        expect((await ledger.task(given.id))?.assigner).toBe('you');
      });
      const usual = await assigned(home, ['process:sweep']);
      expect(usual.task.owner).toBe('process:sweep');
      expect(usual.task.title).toContain('Do your job, as your own steps say');
    }
  });

  it('says that a retired process is retired, and offers neither a message nor a firing', async () => {
    const made = await withProcess('old', ['--messages']);
    await ok(made.home, ['retire', 'process', 'old']);
    await refusesEveryForm(made, 'old', 'old is a process, and it is retired', (stderr) => {
      expect(stderr).toContain('give the job to a person or a model');
      expect(stderr).not.toContain('antctl message');
      expect(stderr).not.toContain('antctl fire');
    });
  });
});
