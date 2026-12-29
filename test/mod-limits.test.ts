// P05 phase 9: modifications under limits (FR-04.20, FR-04.21, FR-03.12, FR-04.09; ADR-0010 points
// 2 and 4; P05 point 0.15): a part named like a core command, or naming one in `overrides`, isn't
// loaded; a part a run of an agent with `can_create_mods = false` last changed isn't loaded, is
// recorded for whoever set the limit, and loads again after a change of yours.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller, type RunIdentity } from '../src/cli/caller.js';
import { listMods } from '../src/cli/mods.js';
import { recordFolder } from '../src/history/recorder.js';
import { ledgerFile } from '../src/home/home.js';
import { MOD_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { CORE_COMMANDS, LedgerGuard, coreRefusal } from '../src/mods/guard.js';
import { PartsLoader } from '../src/mods/loader.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { writePart } from './part-helpers.js';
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

async function ok(home: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await cli(home, argv, env);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

/** A live wake run of person `name`: its id and the token its calls carry. */
async function wake(home: string, name: string): Promise<{ run: string; env: NodeJS.ProcessEnv }> {
  const ledger = await core(home);
  try {
    const run = await ledger.startRun({
      kind: 'wake',
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent: `person:${name}`,
    });
    const identity: RunIdentity = {
      run: run.id,
      task: null,
      runKind: 'wake',
      turn: 1,
      agent: `person:${name}`,
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, env: { [RUN_TOKEN_ENV]: token } };
  } finally {
    await ledger.close();
  }
}

/** The five kinds of part a run writes in the tests, as `[kind, folder]`. */
const KINDS_WRITTEN = [
  ['ability', 'abilities'],
  ['trigger', 'triggers'],
  ['hook', 'hooks'],
  ['command', 'commands'],
  ['check', 'checks'],
] as const;

/**
 * A run's turn writing one part of each kind into your colony, its actions showing each write
 * (P05 point 0.14), recorded as the runner records a turn; the run ends after it.
 */
async function runWritesParts(home: string, run: string, prefix: string): Promise<void> {
  const writes: string[] = [];
  for (const [kind, folder] of KINDS_WRITTEN) {
    writePart(home, `${prefix}-${kind}`, { kind });
    writes.push(`${folder}/${prefix}-${kind}`);
  }
  const ledger = await core(home);
  try {
    await ledger.append({
      type: 'run.turn',
      body: {
        run,
        turn: 1,
        started_at: new Date(Date.now() - 1000).toISOString(),
        ms: 1000,
        actions: writes.length,
        writes,
        refusals: [],
      },
    });
    await recordFolder(ledger, home);
    await ledger.endRun(run, { reason: 'report' });
  } finally {
    await ledger.close();
  }
}

async function modRefusals(home: string): Promise<Record<string, unknown>[]> {
  const ledger = await core(home);
  try {
    return (await ledger.history({ type: MOD_EVENTS.refused })).map(
      (row) => row.body as Record<string, unknown>,
    );
  } finally {
    await ledger.close();
  }
}

/** `antctl mods --json`'s entries as `kind/name` to status. */
async function modStatus(
  home: string,
  env: NodeJS.ProcessEnv = {},
): Promise<Record<string, string>> {
  const listing = JSON.parse(await ok(home, ['mods', '--json'], env)) as {
    entries: { kind: string; name: string; status: string }[];
  };
  return Object.fromEntries(listing.entries.map((e) => [`${e.kind}/${e.name}`, e.status]));
}

describe("the core can't be overridden (FR-04.20, ADR-0010 point 2)", () => {
  it('names the core commands, and refuses a command part named like one or overriding one', () => {
    expect([...CORE_COMMANDS].sort()).toEqual([
      'create',
      'credential',
      'grant',
      'history',
      'ledger',
      'limit',
      'report',
      'retire',
      'revoke',
    ]);
    expect(coreRefusal({ kind: 'command', name: 'limit', dir: 'x' })).toMatch(/named like/);
    expect(
      coreRefusal({ kind: 'command', name: 'my-ledger', dir: 'x', overrides: 'ledger' }),
    ).toMatch(/overrides `\S+ ledger`/);
    expect(coreRefusal({ kind: 'command', name: 'deploy', dir: 'x' })).toBeUndefined();
    // Only a command takes a command's place: an ability named `report` is just an ability.
    expect(coreRefusal({ kind: 'ability', name: 'report', dir: 'x' })).toBeUndefined();
  });

  it('a commands/limit/ part leaves `antctl limit` the built-in and shows as not loaded', async () => {
    const home = await fleet();
    writePart(home, 'limit', { kind: 'command' });
    writePart(path.join(home, 'team', 'projects', 'web', 'mods'), 'my-ledger', {
      kind: 'command',
      extra: 'overrides = "ledger"',
    });
    writePart(home, 'deploy', { kind: 'command' });
    const shown = await ok(home, ['mods']);
    expect(shown).toMatch(
      /^command\/limit 1\.0\.0 +your colony +not loaded: it is named like `\S+ limit`/m,
    );
    expect(shown).toMatch(
      /^command\/my-ledger 1\.0\.0 +project web +not loaded: it overrides `\S+ ledger`/m,
    );
    expect(shown).toMatch(/^command\/deploy 1\.0\.0 +your colony +adds it$/m);
    // Recorded once per version of the part, however often it's loaded, and addressed to you.
    await ok(home, ['mods']);
    const rows = await modRefusals(home);
    expect(rows.map((row) => [row.part, row.why, row.to])).toEqual([
      ['commands/limit', 'core', 'you'],
      ['team/projects/web/mods/commands/my-ledger', 'core', 'you'],
    ]);
    // The built-in `limit` still runs.
    await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    expect(await ok(home, ['limit', 'set', 'ana', 'max_effort', 'high'])).toMatch(/max_effort/);
    // Without the ledger's guard, the loader still never loads it.
    const plain = new PartsLoader({ home });
    expect(await plain.resolve('command', 'limit')).toBeUndefined();
    expect(await plain.resolve('command', 'deploy')).toBeDefined();
  });
});

describe('can_create_mods holds at load time (FR-04.21, FR-03.12, ADR-0010 point 4)', () => {
  it("a part of each kind a limited person's run wrote isn't loaded, and is recorded for the setter", async () => {
    const home = await fleet();
    await ok(home, ['create', 'person', 'boss', '--lane', 'claude-code/haiku']);
    const boss = await wake(home, 'boss');
    // boss creates ana with can_create_mods = false: boss is the limit's setter.
    await ok(
      home,
      [
        'create',
        'person',
        'ana',
        '--lane',
        'claude-code/haiku',
        '--limit',
        'can_create_mods=false',
      ],
      boss.env,
    );
    const ana = await wake(home, 'ana');
    await runWritesParts(home, ana.run, 'ana');
    const status = await modStatus(home);
    for (const [kind] of KINDS_WRITTEN)
      expect(status[`${kind}/ana-${kind}`], kind).toBe('not loaded');
    const shown = await ok(home, ['mods']);
    expect(shown).toMatch(
      new RegExp(
        `^ability/ana-ability 1\\.0\\.0 +your colony +not loaded: abilities/ana-ability/\\S+ was last changed by run:${ana.run} of person:ana, whose can_create_mods was false then \\(set by person:boss\\)`,
        'm',
      ),
    );
    const rows = await modRefusals(home);
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row).toMatchObject({
        why: 'can_create_mods',
        run: ana.run,
        agent: 'person:ana',
        target: 'person:ana',
        to: 'person:boss',
      });
    }
    // Loaded again, nothing new is recorded; an ability that doesn't load can't be given to anyone.
    await ok(home, ['mods']);
    expect(await modRefusals(home)).toHaveLength(5);
    const given = await cli(home, [
      'create',
      'person',
      'cy',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'ana-ability',
    ]);
    expect(given.code).not.toBe(0);
    expect(given.stderr).toMatch(/ana-ability/);

    // Lifting the limit later doesn't load what was written under it (P05 point 0.15) ...
    await ok(home, ['limit', 'remove', 'ana', 'can_create_mods'], boss.env);
    expect((await modStatus(home))['ability/ana-ability']).toBe('not loaded');
    // ... but your later edit of one does, and only that one (with no run live, it's yours).
    const ledger = await core(home);
    try {
      await ledger.endRun(boss.run, { reason: 'report' });
      // Not in the same millisecond as the run's end, which still counts as while it was live.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await recordFolder(ledger, home);
    } finally {
      await ledger.close();
    }
    appendFileSync(path.join(home, 'abilities', 'ana-ability', 'ability.toml'), '# checked\n');
    const after = await modStatus(home);
    expect(after['ability/ana-ability']).toBe('in use');
    expect(after['hook/ana-hook']).toBe('not loaded');
    await ok(home, [
      'create',
      'person',
      'cy',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'ana-ability',
    ]);
  });

  it('the same parts written by a run of an unlimited person load', async () => {
    const home = await fleet();
    await ok(home, ['create', 'person', 'bo', '--lane', 'claude-code/haiku']);
    const bo = await wake(home, 'bo');
    await runWritesParts(home, bo.run, 'bo');
    const status = await modStatus(home);
    for (const [kind] of KINDS_WRITTEN) expect(status[`${kind}/bo-${kind}`], kind).toBe('in use');
    expect(await modRefusals(home)).toEqual([]);
  });

  it('a process running as a limited person is held to its limit too (ADR-0009 §4)', async () => {
    const home = await fleet();
    await ok(home, [
      'create',
      'person',
      'ana',
      '--lane',
      'claude-code/haiku',
      '--limit',
      'can_create_mods=false',
    ]);
    const files = path.join(home, '..', 'flow');
    mkdirSync(files, { recursive: true });
    writeFileSync(path.join(files, 'process.md'), 'Tidy up.\n');
    await ok(home, [
      'create',
      'process',
      'tidy',
      '--report-to',
      'you',
      '--files',
      files,
      '--messages',
      '--lane',
      'claude-code/haiku',
      '--as',
      'ana',
    ]);
    const ledger = await core(home);
    let run: string;
    try {
      const started = await ledger.startRun({
        kind: 'process',
        task: (
          await ledger
            .as(resolveCaller({}))
            .createTask({ kind: 'check', title: 'tidy', lane: 'claude-code/haiku' })
        ).id,
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: 'process:tidy',
      });
      run = started.id;
    } finally {
      await ledger.close();
    }
    await runWritesParts(home, run, 'tidy');
    expect((await modStatus(home))['ability/tidy-ability']).toBe('not loaded');
    const rows = await modRefusals(home);
    expect(rows[0]).toMatchObject({ agent: 'process:tidy', target: 'person:ana', to: 'you' });
  });

  it('built-in parts and --safe are unaffected; a hand-written part is yours and loads', async () => {
    const home = await fleet();
    writePart(home, 'mine', { kind: 'ability' });
    const ledger = await core(home);
    try {
      const loader = new PartsLoader({ home, guard: new LedgerGuard(ledger, home) });
      expect(await loader.resolve('ability', 'mine')).toBeDefined();
      expect(await loader.resolve('adapter', 'claude-code')).toBeDefined();
      const listing = await listMods(loader);
      expect(listing.entries.map((e) => [e.name, e.status])).toEqual([['mine', 'in use']]);
      expect((await ledger.fileAuthor('abilities/mine/ability.toml'))?.text).toBe('yours');
    } finally {
      await ledger.close();
    }
    const safe = await ok(home, ['mods', '--safe']);
    expect(safe).not.toMatch(/mine/);
  });
});
