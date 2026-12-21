// P11 phase 10: the coding pack (FR-16.15, FR-16.17, FR-16.11, FR-16.02–FR-16.04; DESIGN Part B,
// B7, B9; P11 point 0.16). The pack lints; then, scripted: the coder hands in a commit and asks the
// reviewer for a review, its own merge is refused, and the reviewer merges what it approved, so
// nobody merges their own work; the change path's checks run in a test copy with the fake tool and
// leave your colony as it was; the disk-watch step fires the disk-cleanup process on `disk.stuck`.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { runHooks } from '../src/daemon/hooks.js';
import { fireProcesses } from '../src/daemon/fire.js';
import { EXAMPLES_DIR } from '../src/example/index.js';
import { fillPullHeads } from '../src/host-api/handed-in.js';
import { ModHost } from '../src/host/client.js';
import { DISK_EVENTS, MERGE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { serveMerge } from '../src/merge/serve.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND, PIPE_ENV, SETTINGS_FILE } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { loadOutputTypes } from '../src/reports/types.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { noHooksDir } from '../src/worktrees/git.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { noStore } from './fake-store.js';
import { addGoal, assign, core, liveRun, ok } from './goal-helpers.js';
import { tempDir, withoutAgentTools } from './helpers.js';
import { fakeHost } from './host-helpers.js';
import { commandLines, describePackLints, filesUnder, packExamples, words } from './pack-lints.js';
import { git as g, scratchRepo } from './repo-helpers.js';
import { cli, folder } from './work-helpers.js';

const PACK = path.join(EXAMPLES_DIR, 'coding');

describePackLints('coding', {
  examples: [
    'coding/change-path',
    'coding/coder',
    'coding/disk-cleanup',
    'coding/merging',
    'coding/reviewer',
    'coding/worktree-choices',
  ],
  hooks: ['disk-watch'],
  commands: 20,
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

/** Copies the pack's person or process `name` with its suggested abilities, and `args`. */
async function copy(home: string, name: string, args: string[]): Promise<void> {
  const example = (await packExamples('coding')).find((one) => one.name === `coding/${name}`)!;
  const abilities = (example.manifest!.suggests?.abilities ?? []).flatMap((ability) => [
    '--ability',
    ability,
  ]);
  await ok(home, [
    'create',
    example.manifest!.kind,
    name,
    ...args,
    ...abilities,
    '--files',
    path.join(example.folder, 'files'),
  ]);
}

/** `antctl <argv>` in this process, with git on the path and the fake `gh`. */
async function run(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', ...env },
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    gh: fakeHost().gh,
  });
  return { code, stdout, stderr };
}

/** A repository with no remote and a `feat` branch one commit ahead of `main`. */
function localRepo(): { repo: string; commit: string } {
  const { repo } = scratchRepo({ 'health.txt': 'none\n' });
  g(repo, 'remote', 'remove', 'origin');
  g(repo, 'checkout', '--quiet', '-b', 'feat');
  writeFileSync(path.join(repo, 'health.txt'), 'ok\n');
  g(repo, 'commit', '--quiet', '-am', 'health check');
  const commit = g(repo, 'rev-parse', 'HEAD');
  g(repo, 'checkout', '--quiet', 'main');
  return { repo, commit };
}

describe('the coding pack at work (B7, B9)', () => {
  it("nobody merges their own work: the coder's merge is refused, the reviewer merges what it approved (FR-16.15)", async () => {
    const home = await folder();
    addFakeTool(home);
    await copy(home, 'coder', ['--lane', 'fake/report']);
    await copy(home, 'reviewer', ['--lane', 'fake/silent']);
    const { repo, commit } = localRepo();
    await ok(home, ['project', 'add', 'shop', repo]);
    const goal = await addGoal(home, ['Add a health check', '--project', 'shop']);
    const task = await assign(home, [
      'coder',
      '--goal',
      goal,
      '--task',
      'Add a health check',
      '--done-when',
      'health.txt says ok',
    ]);
    const ledger: Ledger = await core(home);
    cleanups.push(() => ledger.close());
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
    );
    const git = {
      env: allowedEnvironment(DEFAULT_SETTINGS.runs.baseEnvironment, process.env),
      noHooks: noHooksDir(home),
    };
    const host = fakeHost();
    const deps = { ledger, home, git, gh: host.gh, loader: new PartsLoader({ home }) };
    const server = await PipeServer.start({
      ledger,
      handIn: (identity, report) => fillPullHeads(deps, identity, report),
      merge: (identity, call) =>
        serveMerge(deps, identity, {
          target: call.target,
          ...(call.commit === undefined ? {} : { commit: call.commit }),
        }),
    });
    cleanups.push(() => server.stop());

    // The coder, as its flow says: the review to the reviewer, then its report with the commit.
    const coder = await liveRun(home, 'person:coder', { task });
    server.open(coder.token, coder.identity, {
      outputTypes: await loadOutputTypes(new PartsLoader({ home }), 'shop'),
    });
    const coderEnv = { ...coder.env, [PIPE_ENV]: server.address };
    const review = await assign(
      home,
      [
        'reviewer',
        '--part-of',
        task,
        '--reviews',
        task,
        '--task',
        'Review the change for the health check',
        '--done-when',
        'A verdict per commit handed in',
      ],
      coder.env,
    );
    await ok(
      home,
      [
        'report',
        '--status',
        'done',
        '--summary',
        'health check added',
        '--outputs',
        `commit feat ${commit}`,
        '--unsure',
        'none',
        '--next',
        'the reviewer reviews and merges',
      ],
      coderEnv,
    );
    // Its own merge: refused, since the coder hasn't the pull-requests ability.
    const own = await run(home, ['merge', task.slice(-8), '--commit', commit], coderEnv);
    expect(own.code).toBe(3);
    expect(own.stderr).toContain("person:coder hasn't the pull-requests ability");

    // The reviewer, as its flow says: it approves the commit, and merges exactly that one.
    const reviewer = await liveRun(home, 'person:reviewer', { task: review });
    server.open(reviewer.token, reviewer.identity);
    const merged = await run(home, ['merge', task.slice(-8), '--commit', commit], {
      ...reviewer.env,
      [PIPE_ENV]: server.address,
    });
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.stdout).toContain(`merged ${commit.slice(0, 12)} into main`);
    const merges = await ledger.history({ type: MERGE_EVENTS.merged });
    expect(merges).toHaveLength(1);
    for (const row of merges) {
      const body = row.body as { task: string; by: string };
      expect(body.by).toBe('person:reviewer');
      expect((await ledger.task(body.task))?.owner).not.toBe(body.by);
    }
    expect((await ledger.history({ type: MERGE_EVENTS.refused })).at(-1)?.body).toMatchObject({
      by: 'person:coder',
    });
    // The rules that hold it in place, as the pack ships them.
    const rules = readFileSync(path.join(PACK, 'reviewer', 'files', 'rules.md'), 'utf8');
    expect(rules).toContain('Never merge a pull request or commit you wrote');
    const coderSuggests = (await packExamples('coding')).find((one) => one.name === 'coding/coder')!
      .manifest!.suggests!;
    expect(coderSuggests.abilities).not.toContain('pull-requests');
  });

  it("the change path's checks run in a test copy with the fake tool and leave your colony unchanged (FR-16.17)", async () => {
    const home = await folder();
    addFakeTool(home);
    const flow = readFileSync(
      path.join(PACK, 'change-path', 'files', 'procedures', 'change-path.md'),
      'utf8',
    );
    // Your colony as it is, but for work/, where the change's draft and test copy go.
    const snapshot = (): Map<string, string> =>
      new Map(
        filesUnder(home)
          .filter((file) => !path.relative(home, file).startsWith('work'))
          .map((file) => [
            path.relative(home, file),
            createHash('sha256').update(readFileSync(file)).digest('hex'),
          ]),
      );
    const before = snapshot();

    // Step 2: the draft, a copy of the part under work/_changes/<change>/draft/.
    const change = path.join(home, 'work', '_changes', 'fake-fix');
    const draft = path.join(change, 'draft', 'adapters', 'fake');
    cpSync(path.join(home, 'adapters', 'fake'), draft, { recursive: true });
    const entry = path.join(draft, 'index.js');
    writeFileSync(entry, `${readFileSync(entry, 'utf8')}\n// a small fix\n`);

    // Step 4.1: the test copy holds what the flow lists, then the draft over it.
    const test = path.join(change, 'test');
    const copied = [
      SETTINGS_FILE,
      'lanes.toml',
      'abilities',
      'adapters',
      'triggers',
      'commands',
      'output-types',
      'front-doors',
      'hooks',
      'checks',
    ];
    for (const name of copied) {
      expect(flow).toContain(`\`${name.endsWith('.toml') ? name : `${name}/`}\``);
      const from = path.join(home, name);
      if (existsSync(from)) cpSync(from, path.join(test, name), { recursive: true });
    }
    cpSync(path.join(change, 'draft'), test, { recursive: true });

    // Steps 4.2–4.4: the flow's own command lines, run against the test copy, in order.
    const lines = commandLines(flow).filter((line) =>
      line.startsWith(`${COMMAND} --colony <test-copy> `),
    );
    expect(lines.map((line) => words(line)[3])).toEqual(['init', 'doctor', 'check']);
    for (const line of lines) {
      const argv = words(line)
        .slice(3)
        .map((word) => (word === '<lane>' ? 'fake/report' : word));
      // Your environment with no agent tool in reach, so only the fake tool runs.
      const result = await cli(test, argv, withoutAgentTools(process.env));
      expect(result.code, `${line}: ${result.stdout}${result.stderr}`).toBe(0);
    }
    const copyLedger = await core(test);
    cleanups.push(() => copyLedger.close());
    expect(await copyLedger.tasks({ kind: 'check' })).toEqual([
      expect.objectContaining({ lane: 'fake/report', state: 'done' }),
    ]);
    // Your colony: not a file changed, and its ledger holds no check.
    expect(snapshot()).toEqual(before);
    const yours = await core(home);
    cleanups.push(() => yours.close());
    expect(await yours.tasks({ kind: 'check' })).toEqual([]);
  }, 60_000);

  it('the disk-watch step fires the disk-cleanup process when a worktree is stuck (FR-16.15)', async () => {
    const home = await folder();
    addFakeTool(home);
    await copy(home, 'disk-cleanup', [
      '--report-to',
      'you',
      '--mode',
      'ongoing',
      '--messages',
      '--schedule',
      '0 9 * * 1',
      '--lane',
      'fake/report',
    ]);
    const files = path.join(PACK, 'disk-cleanup', 'files');
    cpSync(path.join(files, 'hooks'), path.join(home, 'hooks'), { recursive: true });
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    cleanups.push(
      () => ledger.close(),
      () => host.stop(),
    );
    const deps = {
      ledger,
      home,
      loader: new PartsLoader({ home }),
      host,
      log: () => undefined,
    };
    await runHooks(deps);
    await ledger.recordHarness(DISK_EVENTS.stuck, {
      path: 'work/shop/t/1a2b3c4d',
      project: 'shop',
      to: 'you',
      tries: 3,
      why: "worktree work/shop/t/1a2b3c4d couldn't be removed after 3 tries (busy)",
    });
    expect((await runHooks(deps)).ran).toEqual(['hook/disk-watch']);
    const fired = await fireProcesses({ ...deps, settings: DEFAULT_SETTINGS }, Date.now());
    expect(fired.fired).toEqual([
      expect.objectContaining({ process: 'disk-cleanup', cause: 'message' }),
    ]);
    const brief = (await ledger.task(fired.fired[0]!.task!))!;
    expect(brief.owner).toBe('process:disk-cleanup');
  });
});
