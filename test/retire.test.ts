// P05 phase 6: retiring (FR-14.10, FR-14.12, FR-03.05; DESIGN A8; P05 point 0.13): the folder
// moves to `_retired/` with nothing deleted, the limits the agent set and the grants it gave pass
// to its creator (or the next one up, or you), and the processes running as a retired person are
// held until they're granted `as` another person.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, type RunIdentity } from '../src/cli/caller.js';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { GRANT_EVENTS, LIMIT_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { tempDir } from './helpers.js';
import { noStore } from './fake-store.js';
import { cli, folder } from './work-helpers.js';

const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
`;

async function fleet(): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  return home;
}

async function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

/** A live run of agent `ref`, and the token its calls carry. */
async function runOf(home: string, ref: string): Promise<{ env: NodeJS.ProcessEnv; run: string }> {
  const ledger = await core(home);
  try {
    const kind = ref.startsWith('person:') ? 'wake' : 'process';
    const task =
      kind === 'process'
        ? await ledger.createTask({ kind: 'check', title: 't', lane: 'claude-code/haiku' })
        : undefined;
    const agent = ref as `person:${string}`;
    const run = await ledger.startRun({
      ...(task ? { task: task.id } : {}),
      kind: kind as 'wake',
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent,
    });
    const identity: RunIdentity = {
      run: run.id,
      task: task?.id ?? null,
      runKind: kind as 'wake',
      turn: 1,
      agent,
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { env: { [RUN_TOKEN_ENV]: token }, run: run.id };
  } finally {
    await ledger.close();
  }
}

async function ok(home: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await cli(home, argv, env);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

async function person(
  home: string,
  name: string,
  env: NodeJS.ProcessEnv = {},
  extra: string[] = [],
): Promise<void> {
  await ok(home, ['create', 'person', name, '--lane', 'claude-code/haiku', ...extra], env);
}

/** Runs `antctl` in a fake terminal of your own, typing back the code it prints. */
async function typed(
  home: string,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    isTerminal: true,
    readLine: async () => /type ([A-Z]{4}) and press Enter/.exec(stdout)?.[1] ?? '',
    processChain: async () => [
      { pid: process.pid, ppid: 4, startedAt: Date.now() - 1000, name: 'node.exe' },
      { pid: 4, ppid: 0, startedAt: 0, name: 'pwsh.exe' },
    ],
  };
  const code = await main([...argv, '--colony', home], io);
  return { code, stdout, stderr };
}

interface Shown {
  state: string;
  limits: { key: string; value: unknown; setter: string }[];
  grants: { kind: string; name: string; giver: string }[];
  held?: { person: string };
}

async function shown(home: string, name: string): Promise<Shown> {
  const result = await cli(home, ['status', name, '--json']);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Shown;
}

describe('retiring hands over what the agent set and gave (FR-14.10, FR-03.05)', () => {
  it("passes B's limits and grants to A; with A retired too, to you, and loosening needs your code", async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--credential', 'npm']);
    const asAna = (await runOf(home, 'person:ana')).env;
    await person(home, 'bo', asAna, ['--credential', 'npm']);
    const asBo = (await runOf(home, 'person:bo')).env;
    await person(home, 'cy', asBo, ['--limit', 'max_effort=low', '--credential', 'npm']);
    expect((await shown(home, 'cy')).limits).toEqual([
      expect.objectContaining({ key: 'max_effort', setter: 'person:bo' }),
    ]);
    // Before bo is retired, ana can't loosen what bo set.
    const before = await cli(home, ['limit', 'set', 'cy', 'max_effort', 'high'], asAna);
    expect(before.code).toBe(EXIT.refused);

    const out = await ok(home, ['retire', 'person', 'bo']);
    expect(out).toContain('retired person bo');
    expect(out).toContain('what it was responsible for passes to person:ana:');
    expect(out).toContain('limit max_effort on person:cy passes to person:ana');
    expect(out).toContain('grant credential npm to person:cy passes to person:ana');
    const cy = await shown(home, 'cy');
    expect(cy.limits).toEqual([
      expect.objectContaining({ key: 'max_effort', setter: 'person:ana' }),
    ]);
    expect(cy.grants).toEqual([expect.objectContaining({ name: 'npm', giver: 'person:ana' })]);
    expect(readFileSync(path.join(home, 'persons', 'cy', 'person.toml'), 'utf8')).toContain(
      'max_effort = "low"  # set by person:ana',
    );
    // FR-03.05's third AC: bo's creator can change what bo set, and take back what bo gave.
    await ok(home, ['limit', 'set', 'cy', 'max_effort', 'medium'], asAna);
    await ok(home, ['revoke', 'cy', 'credential', 'npm'], asAna);
    await ok(home, ['grant', 'cy', 'credential', 'npm'], asAna);

    // With ana retired too, it passes to you.
    expect(await ok(home, ['retire', 'person', 'ana'])).toContain(
      'limit max_effort on person:cy passes to you',
    );
    expect((await shown(home, 'cy')).limits).toEqual([
      expect.objectContaining({ key: 'max_effort', setter: 'you' }),
    ]);
    await person(home, 'dee');
    const asDee = (await runOf(home, 'person:dee')).env;
    const byDee = await cli(home, ['limit', 'remove', 'cy', 'max_effort'], asDee);
    expect(byDee.code).toBe(EXIT.refused);
    const plain = await cli(home, ['limit', 'set', 'cy', 'max_effort', 'max']);
    expect(plain.code).toBe(EXIT.refused);
    expect(plain.stderr).toMatch(/not confirmed/);
    const confirmed = await typed(home, ['limit', 'set', 'cy', 'max_effort', 'max']);
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(confirmed.stdout).toMatch(/loosen max_effort on person:cy from "medium", set by you/);

    const ledger = await core(home);
    try {
      const passed = await ledger.history({ type: LIMIT_EVENTS.passed });
      expect(passed.map((row) => [row.actor, (row.body as { to: string }).to])).toEqual([
        ['core', 'person:ana'],
        ['core', 'you'],
      ]);
      // cy's npm twice (from bo, then from ana), and the npm ana gave bo, which is retired.
      expect(await ledger.history({ type: GRANT_EVENTS.passed })).toHaveLength(3);
      expect(await ledger.agent('bo')).toMatchObject({ retiredBy: 'local' });
    } finally {
      await ledger.close();
    }
  });

  it('moves the folder to _retired/ with nothing deleted, recorded; the name stays used; a second retire is refused', async () => {
    const home = await fleet();
    const files = path.join(tempDir(), 'bo-files');
    mkdirSync(path.join(files, 'memory'), { recursive: true });
    writeFileSync(path.join(files, 'person.md'), '# Bo\n');
    writeFileSync(path.join(files, 'memory', 'lesson.md'), 'tests first\n');
    await person(home, 'bo', {}, ['--files', files]);
    await ok(home, ['retire', 'person', 'bo']);
    const dir = path.join(home, 'persons', '_retired', 'bo');
    expect(existsSync(path.join(home, 'persons', 'bo'))).toBe(false);
    expect(readFileSync(path.join(dir, 'person.md'), 'utf8')).toBe('# Bo\n');
    expect(readFileSync(path.join(dir, 'memory', 'lesson.md'), 'utf8')).toBe('tests first\n');
    for (const file of ['person.toml', 'rules.md'])
      expect(existsSync(path.join(dir, file))).toBe(true);
    const ledger = await core(home);
    try {
      const latest = await ledger.fileLatest();
      expect(latest.get('persons/_retired/bo/memory/lesson.md')?.hash).toBeTruthy();
      expect(latest.get('persons/bo/memory/lesson.md')?.hash ?? null).toBeNull();
    } finally {
      await ledger.close();
    }
    const status = await shown(home, 'bo');
    expect(status.state).toBe('retired');
    const reuse = await cli(home, ['create', 'person', 'bo', '--lane', 'claude-code/haiku']);
    expect(reuse.code).toBe(EXIT.refused);
    expect(reuse.stderr).toMatch(/since retired/);
    const again = await cli(home, ['retire', 'person', 'bo']);
    expect(again.code).toBe(EXIT.refused);
    expect(again.stderr).toMatch(/retired already/);
    const grant = await cli(home, ['grant', 'bo', 'credential', 'npm']);
    expect(grant.code).toBe(EXIT.refused);
    expect(grant.stderr).toMatch(/retired: it gets no new grants/);
    const limit = await cli(home, ['limit', 'set', 'bo', 'max_effort', 'low']);
    expect(limit.code).toBe(EXIT.refused);
    const wrongKind = await cli(home, ['retire', 'process', 'bo']);
    expect(wrongKind.code).toBe(EXIT.usage);
  });
});

describe('a process running as a retired person is held (FR-14.10, P05 point 0.13)', () => {
  it('is held, its run ends, and it runs again once granted `as` another person', async () => {
    const home = await fleet();
    await person(home, 'bo', {}, ['--credential', 'deploy-token']);
    await person(home, 'dee');
    const files = path.join(tempDir(), 'p-files');
    mkdirSync(files, { recursive: true });
    writeFileSync(path.join(files, 'process.md'), '# Check\n');
    await ok(home, [
      'create',
      'process',
      'morning',
      '--report-to',
      'you',
      '--messages',
      '--files',
      files,
      '--as',
      'bo',
    ]);
    const live = await runOf(home, 'process:morning');
    const out = await ok(home, ['retire', 'person', 'bo']);
    expect(out).toContain("process:morning ran as bo: held until it's granted `as` another person");
    expect(out).toContain(`ended run ${live.run}, which ran as bo: revoked`);
    const held = await shown(home, 'morning');
    expect(held.state).toBe('held');
    expect(held.held).toMatchObject({ person: 'bo' });
    expect(held.grants).toEqual([]);
    expect((await cli(home, ['status', '--all'])).stdout).toMatch(
      /morning: held: it ran as person:bo, which is retired/,
    );
    // The everyday status names it too, and where the why is.
    expect((await cli(home, ['status'])).stdout).toMatch(
      /^! morning can't run: `antctl status --all`/m,
    );
    expect(
      readFileSync(path.join(home, 'processes', 'morning', 'process.toml'), 'utf8'),
    ).not.toMatch(/^as_person/m);
    const ledger = await core(home);
    try {
      expect((await ledger.run(live.run))?.endReason).toBe('revoked');
    } finally {
      await ledger.close();
    }
    // A retired person can't be run as.
    const toRetired = await cli(home, ['grant', 'morning', 'as', 'bo']);
    expect(toRetired.code).toBe(EXIT.refused);
    await ok(home, ['grant', 'morning', 'as', 'dee']);
    const ready = await shown(home, 'morning');
    expect(ready.state).toBe('ready');
    expect(ready.held).toBeUndefined();
    // Retiring a process: its folder goes to processes/_retired/.
    await ok(home, ['retire', 'process', 'morning']);
    expect(existsSync(path.join(home, 'processes', '_retired', 'morning', 'process.md'))).toBe(
      true,
    );
  });
});
