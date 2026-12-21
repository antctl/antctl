// P07 phases 1, 3, 5 and 6 against a real Herdr (ADR-0019; P07 point 0.10): only with
// ANTCTL_REAL_HERDR=1 on Windows, against a scratch core (test/real-herdr-helpers.ts); your core
// is only listed, before and after. Left for you to run: see the plan's Results.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DetectPlanSchema } from '../src/adapters/contract.js';
import { coreCaller, localCaller } from '../src/cli/caller.js';
import { callChecked, ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { ENV_PREFIX, SETTINGS_FILE } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { resolveProgram } from '../src/proc/resolve.js';
import { runTask } from '../src/runs/runner.js';
import { HerdrRuntime, folderLabel } from '../src/runtime/herdr/runtime.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { killTree } from '../src/proc/kill.js';
import { BIN, runNode, tempDir } from './helpers.js';
import { folder } from './work-helpers.js';
import { REAL_HERDR, scratchHerdr } from './real-herdr-helpers.js';

describe.skipIf(!REAL_HERDR)('the Herdr client against a scratch core (P07 phase 1)', () => {
  it('runs, lists, reads, labels, interrupts, kills and removes a terminal; a name taken is typed', async () => {
    const herdr = await scratchHerdr();
    try {
      const { client } = herdr;
      const terminal = {
        argv: [
          process.execPath,
          '-e',
          'console.log("real " + process.env.FL_TEST_VALUE); process.stdin.resume();',
        ],
        cwd: tempDir(),
        env: { FL_TEST_VALUE: 'herdr' },
        name: 'ac-real-one',
        labels: { antctl: 'realtest' },
        noParent: true,
        noNotify: true,
      };
      const started = await client.run(terminal);
      expect((await client.list({ antctl: 'realtest' })).map((t) => t.address)).toEqual([
        started.address,
      ]);
      await expect
        .poll(() => client.read(started.address), { timeout: 10_000 })
        .toContain('real herdr');
      await expect(client.run(terminal)).rejects.toMatchObject({ kind: 'name_taken' });
      expect((await client.label(started.address, { taken: 'yes' })).labels).toMatchObject({
        taken: 'yes',
      });
      await client.interrupt(started.address);
      await client.kill(started.address);
      await expect
        .poll(async () => (await client.get(started.address)).state, { timeout: 10_000 })
        .toBe('finished');
      expect(await client.rm(started.address)).toBe(started.address);
    } finally {
      await herdr.stop();
    }
  }, 120_000);
});

describe.skipIf(!REAL_HERDR)('the launcher in a terminal on a scratch core (P07 phase 3)', () => {
  it('runs a fake agent to its report in a terminal with the 0.4 labels, removed afterwards', async () => {
    const herdr = await scratchHerdr();
    const home = await folder();
    addFakeTool(home);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    try {
      const part = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
      const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
      const program = resolveProgram(plan.program, process.env)!;
      const task = await ledger
        .as(localCaller())
        .createTask({ kind: 'check', title: 'check fake/secret', lane: 'fake/secret' });
      let labels: Record<string, string> = {};
      const runtime = new (class extends HerdrRuntime {
        override async release(...args: Parameters<HerdrRuntime['release']>): Promise<void> {
          const [, run] = args;
          labels = (await herdr.client.get(run.terminal!)).labels;
          expect(await herdr.client.read(run.terminal!)).not.toContain(`sk-${'a'.repeat(30)}`);
          return super.release(...args);
        }
      })(herdr.client, { labels: ['show=beside'] });
      const outcome = await runTask(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: DEFAULT_SETTINGS,
          ledger,
          host,
          receiver: pipe,
          runtime,
        },
        {
          task,
          kind: 'check',
          lane: { name: 'fake/secret', tool: 'fake', model: 'secret', pool: 'fake-plan' },
          part,
          program,
          why: 'a test',
          prompt: 'Hand in your report.',
          context: 'You are on a test run.\n',
          goal: 'check',
        },
      );
      expect(outcome.reason).toBe('report');
      expect(labels).toMatchObject({ antctl: folderLabel(home), kind: 'check', show: 'beside' });
      expect(await herdr.client.list({ antctl: folderLabel(home) }, true)).toEqual([]);
    } finally {
      await pipe.stop();
      await host.stop();
      await ledger.close();
      await herdr.stop();
    }
  }, 120_000);
});

// One real turn on claude-code/haiku at low, only with ANTCTL_REAL_TOOLS=1 as well (P07 Quota care).
const REAL_TOOLS = process.env[`${ENV_PREFIX}REAL_TOOLS`] === '1';
describe.skipIf(!REAL_HERDR || !REAL_TOOLS)('antctl check in a terminal (P07 phase 3)', () => {
  it('passes on claude-code/haiku at low in a scratch core’s terminal, removed afterwards', async () => {
    const herdr = await scratchHerdr();
    try {
      const home = path.join(tempDir(), 'fleet');
      const init = runNode(['init', '--no-check', '--colony', home], { env: herdr.env });
      expect(init.code, init.stderr).toBe(0);
      writeFileSync(path.join(home, SETTINGS_FILE), 'runtime = "herdr"\n');
      const check = runNode(['check', '--lane', 'claude-code/haiku', '--colony', home], {
        env: herdr.env,
      });
      expect(check.stdout, check.stderr).toMatch(/passed +claude-code\/haiku/);
      expect(await herdr.client.list({ antctl: folderLabel(home) }, true)).toEqual([]);
    } finally {
      await herdr.stop();
    }
  }, 300_000);
});

// The daemon's one real turn (P07 phase 5): only with ANTCTL_REAL_TOOLS=1 as well.
describe.skipIf(!REAL_HERDR || !REAL_TOOLS)('the daemon in a terminal (P07 phase 5)', () => {
  it('runs a person’s one task on claude-code/haiku at low in a labelled terminal while watch follows it', async () => {
    const herdr = await scratchHerdr();
    const home = path.join(tempDir(), 'fleet');
    let daemon: ChildProcess | undefined;
    try {
      const antctl = (argv: string[]) => {
        const result = runNode([...argv, '--colony', home], { env: herdr.env });
        expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
        return result.stdout;
      };
      antctl(['init', '--no-check']);
      const file = path.join(home, SETTINGS_FILE);
      writeFileSync(
        file,
        readFileSync(file, 'utf8')
          .replace(/^runtime = "auto"/m, 'runtime = "herdr"')
          .replace(/^cycle_seconds = \d+/m, 'cycle_seconds = 1'),
      );
      // Lane states from the tools' own checks, with no model call (a warning exits non-zero).
      runNode(['doctor', '--colony', home], { env: herdr.env });
      antctl(['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
      const goal = antctl(['goal', 'add', 'say hello']).split('\n')[0]!;
      const task = antctl([
        'assign',
        'ana',
        '--goal',
        goal,
        '--effort',
        'low',
        '--task',
        'Hand in your report at once: STATUS done, SUMMARY hello, OUTPUTS none, UNSURE none, NEXT none.',
        '--done-when',
        'the report is handed in',
      ]).split('\n')[0]!;
      daemon = spawn(process.execPath, [BIN, 'daemon', '--colony', home], {
        env: herdr.env,
        stdio: 'ignore',
        windowsHide: true,
      });
      let watched = '';
      const watching = new Promise<number | null>((resolve) => {
        const watch = spawn(process.execPath, [BIN, 'watch', task, '--colony', home], {
          env: herdr.env,
          windowsHide: true,
        });
        watch.stdout.setEncoding('utf8');
        watch.stdout.on('data', (text: string) => (watched += text));
        watch.on('close', resolve);
      });
      await expect
        .poll(async () => (await herdr.client.list({ antctl: folderLabel(home) }))[0]?.labels, {
          timeout: 120_000,
        })
        .toMatchObject({ person: 'ana', task: task.slice(-8), kind: 'task' });
      expect(await watching).toBe(0);
      expect(watched).toMatch(/^terminal t\S* .*hc attach/);
      expect(watched).toMatch(/ended: report/);
      expect(watched).toMatch(/is done/);
      expect(await herdr.client.list({ antctl: folderLabel(home) }, true)).toEqual([]);
    } finally {
      if (daemon?.pid !== undefined) await killTree(daemon.pid);
      await herdr.stop();
    }
  }, 600_000);
});

describe.skipIf(!REAL_HERDR)('taking a terminal over on a scratch core (P07 phase 6)', () => {
  it('stops the run at `take` and opens the fake tool on its session with the keyboard', async () => {
    const herdr = await scratchHerdr();
    const home = await folder();
    addFakeTool(home);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    try {
      const part = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
      const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
      const program = resolveProgram(plan.program, process.env)!;
      const task = await ledger
        .as(localCaller())
        .createTask({ kind: 'check', title: 'check fake/hang', lane: 'fake/hang' });
      const running = runTask(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: DEFAULT_SETTINGS,
          ledger,
          host,
          receiver: pipe,
          runtime: new HerdrRuntime(herdr.client, { labels: [] }),
        },
        {
          task,
          kind: 'check',
          lane: { name: 'fake/hang', tool: 'fake', model: 'hang', pool: 'fake-plan' },
          part,
          program,
          why: 'a test',
          prompt: 'Hand in your report.',
          context: 'You are on a test run.\n',
          goal: 'check',
        },
      );
      await expect
        .poll(async () => (await herdr.client.list({ antctl: folderLabel(home) })).length, {
          timeout: 30_000,
        })
        .toBe(1);
      const [terminal] = await herdr.client.list({ antctl: folderLabel(home) });
      const address = terminal!.address;
      await expect
        .poll(() => herdr.client.read(address), { timeout: 30_000 })
        .toContain('turn 1 started');
      await herdr.client.call('terminal.send', { terminal: address, text: 'take' });
      expect((await running).reason).toBe('stopped');
      await expect
        .poll(() => herdr.client.read(address), { timeout: 30_000 })
        .toMatch(/TAKEOVER session=\S+ token=none/);
      expect((await herdr.client.get(address)).labels).toMatchObject({ taken: 'yes' });
      await herdr.client.call('terminal.send', { terminal: address, text: 'ping' });
      await expect
        .poll(() => herdr.client.read(address), { timeout: 30_000 })
        .toContain('TOOL GOT ping');
      await herdr.client.call('terminal.send', { terminal: address, text: 'bye' });
      await expect
        .poll(async () => (await herdr.client.get(address)).state, { timeout: 30_000 })
        .toBe('finished');
      await herdr.client.rm(address);
    } finally {
      await pipe.stop();
      await host.stop();
      await ledger.close();
      await herdr.stop();
    }
  }, 180_000);
});
