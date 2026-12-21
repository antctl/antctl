// P05 phase 4: limits (FR-03.01–FR-03.07, FR-03.12, FR-03.14, FR-08.22, FR-12.14, FR-12.17;
// ADR-0009 §1–5, §8): the keys and how they compare, limits as checked rows in the ledger, who may
// change them, creations inheriting, cascades, the typed confirmation for yours, and the readable
// copies with their mismatches.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, localCaller, type RunIdentity } from '../src/cli/caller.js';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { LIMIT_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { loadSqlite } from '../src/ledger/sqlite.js';
import {
  AGENT_LIMIT_KEYS,
  PROJECT_LIMIT_KEYS,
  atMost,
  bothLimits,
  inheritedValue,
  parseLimit,
  sameLimit,
  type LimitValue,
} from '../src/limits/keys.js';
import { bothAgents } from '../src/limits/limits.js';
import { decide } from '../src/limits/rules.js';
import { replaceTable } from '../src/limits/copies.js';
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

/** A live wake run of person `name`, and the token its calls carry. */
async function runOf(home: string, name: string): Promise<NodeJS.ProcessEnv> {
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
    return { [RUN_TOKEN_ENV]: token };
  } finally {
    await ledger.close();
  }
}

/** Creates person `name` as `env`'s caller (you by default). */
async function person(
  home: string,
  name: string,
  env: NodeJS.ProcessEnv = {},
  extra: string[] = [],
): Promise<void> {
  const made = await cli(
    home,
    ['create', 'person', name, '--lane', 'claude-code/haiku', ...extra],
    env,
  );
  expect(made.code, made.stderr).toBe(0);
}

/** Runs `antctl` in a fake terminal of your own, typing back the code it prints. */
async function typed(
  home: string,
  argv: string[],
  answer: (code: string) => string = (code) => code,
  shell = 'pwsh.exe',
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
    readLine: async () => answer(/type ([A-Z]{4}) and press Enter/.exec(stdout)?.[1] ?? ''),
    processChain: async () => [
      { pid: process.pid, ppid: 4, startedAt: Date.now() - 1000, name: 'node.exe' },
      { pid: 4, ppid: 0, startedAt: 0, name: shell },
    ],
  };
  const code = await main([...argv, '--colony', home], io);
  return { code, stdout, stderr };
}

/** The current limits of `ref` as `status` shows them. */
async function limits(home: string, name: string): Promise<Record<string, unknown>> {
  const result = await cli(home, ['status', name, '--json']);
  expect(result.code, result.stderr).toBe(0);
  const status = JSON.parse(result.stdout) as { limits: { key: string; value: unknown }[] };
  return Object.fromEntries(status.limits.map((limit) => [limit.key, limit.value]));
}

async function refusals(home: string): Promise<Record<string, unknown>[]> {
  const ledger = await core(home);
  try {
    return (await ledger.history({ type: LIMIT_EVENTS.refused })).map(
      (row) => row.body as Record<string, unknown>,
    );
  } finally {
    await ledger.close();
  }
}

describe('the limit keys (FR-03.02, FR-03.03, P05 point 0.7)', () => {
  it('each parses its values and refuses others', () => {
    const cases: [string, unknown, unknown][] = [
      ['allowed_lanes', 'codex/*, claude-code/haiku', ['claude-code/haiku', 'codex/*']],
      ['allowed_lanes', ['claude-code/haiku'], ['claude-code/haiku']],
      ['max_effort', 'high', 'high'],
      ['can_assign', ['bo', 'ana'], ['ana', 'bo']],
      ['budget', 20, { '*': 20 }],
      ['budget', '25%', { '*': 25 }],
      ['budget', { 'claude-plan': 50 }, { 'claude-plan': 50 }],
      ['max_depth', 0, 0],
      ['max_depth', '2', 2],
      ['max_parallel', 3, 3],
      ['can_create_persons', false, false],
      ['can_create_mods', 'no', false],
      ['disk_budget', '20gb', '20GB'],
      ['allowed_sites', 'example.com', ['example.com']],
      ['allowed_vendors', ['openai', 'anthropic'], ['anthropic', 'openai']],
      ['proposals_to', 'rev', 'rev'],
      ['proposals_to', 'you', 'you'],
    ];
    for (const [key, raw, value] of cases) expect(parseLimit(key, raw), key).toEqual(value);
    const bad: [string, unknown][] = [
      ['allowed_lanes', 'haiku'],
      ['max_effort', 'huge'],
      ['can_assign', ['Ana']],
      ['budget', 120],
      ['max_depth', -1],
      ['max_parallel', 0],
      ['can_create_persons', 'maybe'],
      ['disk_budget', 20],
      ['allowed_sites', ['https://x.com']],
      ['allowed_vendors', ['Open AI']],
      ['proposals_to', 'Rev'],
      ['proposals_to', ['rev']],
    ];
    for (const [key, raw] of bad) expect(() => parseLimit(key, raw), key).toThrow(key);
    expect([...PROJECT_LIMIT_KEYS].sort()).toEqual(['allowed_vendors', 'budget']);
    // budget is on both lists since P19 point 10, so twelve different keys make thirteen entries
    expect([...AGENT_LIMIT_KEYS, ...PROJECT_LIMIT_KEYS]).toHaveLength(13);
    expect(new Set([...AGENT_LIMIT_KEYS, ...PROJECT_LIMIT_KEYS]).size).toBe(12);
  });

  it('each compares: a subset, a lower value or false is tighter, and none is the loosest', () => {
    const tighter: [string, unknown, unknown][] = [
      ['allowed_lanes', ['claude-code/haiku'], ['claude-code/*']],
      ['allowed_lanes', ['claude-code/*'], ['claude-code/*', 'codex/*']],
      ['max_effort', 'medium', 'high'],
      ['can_assign', ['ana'], ['ana', 'bo']],
      ['budget', { '*': 10 }, { '*': 20 }],
      ['budget', { '*': 10, 'claude-plan': 5 }, { 'claude-plan': 20 }],
      ['max_depth', 1, 2],
      ['max_parallel', 1, 2],
      ['can_create_persons', false, true],
      ['can_create_mods', false, true],
      ['disk_budget', '512MB', '1GB'],
      ['allowed_sites', ['a.com'], ['a.com', 'b.com']],
      ['allowed_vendors', ['openai'], ['openai', 'anthropic']],
    ];
    for (const [key, raw, looserRaw] of tighter) {
      const a = parseLimit(key, raw);
      const b = parseLimit(key, looserRaw);
      expect(atMost(key, a, b), `${key} ${JSON.stringify(raw)}`).toBe(true);
      expect(atMost(key, b, a), `${key} ${JSON.stringify(looserRaw)}`).toBe(false);
      expect(atMost(key, a, undefined), key).toBe(true);
      expect(atMost(key, undefined, a), key).toBe(false);
      expect(sameLimit(key, a, a)).toBe(true);
      expect(bothLimits(key, a, b), key).toEqual(a);
    }
    // A table of pools leaves the others unlimited: looser than a share of every pool.
    expect(atMost('budget', { 'claude-plan': 5 }, { '*': 20 })).toBe(false);
    expect(atMost('allowed_lanes', ['codex/*'], ['codex/gpt-6-luna'])).toBe(false);
    expect(
      bothLimits('allowed_lanes', ['claude-code/*'], ['claude-code/haiku', 'codex/x']),
    ).toEqual(['claude-code/haiku']);
  });

  it("bind a process running as a person by both its own and the person's (ADR-0009 §4)", () => {
    const own = new Map<string, LimitValue>([
      ['max_effort', 'high'],
      ['max_parallel', 1],
    ]);
    const as = new Map<string, LimitValue>([
      ['max_effort', 'medium'],
      ['allowed_lanes', ['codex/*']],
    ]);
    expect(Object.fromEntries(bothAgents(own, as))).toEqual({
      max_effort: 'medium',
      max_parallel: 1,
      allowed_lanes: ['codex/*'],
    });
  });

  it('pass to a creation: copied, one hop less depth, and the tree-counted ones not at all', () => {
    expect(inheritedValue('max_effort', 'high')).toBe('high');
    expect(inheritedValue('max_depth', 2)).toBe(1);
    expect(inheritedValue('max_depth', 0)).toBe(0);
    for (const key of ['budget', 'max_parallel', 'disk_budget']) {
      expect(
        inheritedValue(key, parseLimit(key, key === 'disk_budget' ? '1GB' : 2)),
      ).toBeUndefined();
    }
  });
});

describe('who may change a limit (FR-03.05, FR-03.06, ADR-0009 §3, P05 point 0.8)', () => {
  const target = { ref: 'person:bo', owner: 'person:ana' as const };
  const current = { value: 'high', setter: 'person:ana' as const };
  it('is decided by setter, target and creator', () => {
    const at = (actor: Parameters<typeof decide>[0]['actor'], next?: string) =>
      decide({ key: 'max_effort', target, actor, current, ...(next ? { next } : {}) });
    expect(at('person:bo', 'medium')).toMatchObject({ kind: 'allowed', loosening: false });
    expect(at('person:bo')).toMatchObject({ kind: 'refused', why: /own limit/ });
    expect(at('person:bo', 'max')).toMatchObject({ kind: 'refused', why: /own limit/ });
    expect(at('person:ana')).toMatchObject({ kind: 'allowed', loosening: true, confirm: false });
    expect(at('person:cy', 'low')).toMatchObject({ kind: 'refused', why: /creator/ });
    expect(at('person:cy')).toMatchObject({ kind: 'refused', why: /one who set max_effort/ });
    expect(at('you')).toMatchObject({ kind: 'allowed', confirm: false });
    expect(
      decide({
        key: 'max_effort',
        target,
        actor: 'you',
        current: { value: 'high', setter: 'you' },
      }),
    ).toMatchObject({ kind: 'allowed', confirm: true });
    expect(at('person:ana', 'high')).toEqual({ kind: 'same' });
    expect(at(null, 'low')).toMatchObject({ kind: 'refused' });
    // The creator's run can't leave its creation looser than itself.
    expect(
      decide({
        key: 'max_effort',
        target,
        actor: 'person:ana',
        current,
        bound: { value: 'high', on: 'person:ana' },
      }),
    ).toMatchObject({ kind: 'refused', why: /looser than person:ana/ });
  });
});

describe('limits in the ledger (FR-03.01, FR-03.04, FR-03.14)', () => {
  it('a person created with none has none; set applies, remove lifts, each recorded with its setter', async () => {
    const home = await fleet();
    await person(home, 'ana');
    expect(await limits(home, 'ana')).toEqual({});
    const set = await cli(home, ['limit', 'set', 'ana', 'max_effort', 'high']);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toMatch(/set max_effort = high on person:ana \(row #\d+\)/);
    expect(await limits(home, 'ana')).toEqual({ max_effort: 'high' });
    const toml = readFileSync(path.join(home, 'persons', 'ana', 'person.toml'), 'utf8');
    expect(toml).toMatch(/\[limits\]\nmax_effort = "high" {2}# set by you\n/);
    const same = await cli(home, ['limit', 'set', 'ana', 'max_effort', 'high']);
    expect(same.stdout).toMatch(/already/);
    // Tightening your own needs no confirmation.
    expect((await cli(home, ['limit', 'set', 'ana', 'max_effort', 'low'])).code).toBe(0);
    const ledger = await core(home);
    try {
      const rows = await ledger.history({ type: LIMIT_EVENTS.set });
      expect(rows.map((row) => [row.actor, row.body])).toEqual([
        ['local', { target: 'person:ana', key: 'max_effort', value: 'high', setter: 'you' }],
        ['local', { target: 'person:ana', key: 'max_effort', value: 'low', setter: 'you' }],
      ]);
    } finally {
      await ledger.close();
    }
    const removed = await typed(home, ['limit', 'remove', 'ana', 'max_effort']);
    expect(removed.code, removed.stderr).toBe(0);
    expect(await limits(home, 'ana')).toEqual({});
    expect(readFileSync(path.join(home, 'persons', 'ana', 'person.toml'), 'utf8')).toMatch(
      /\[limits\]\n$/,
    );
    const bad = await cli(home, ['limit', 'set', 'ana', 'speed', 'fast']);
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.stderr).toMatch(/isn't a limit key.*max_effort/);
    expect((await cli(home, ['limit', 'set', 'ana', 'max_effort', 'huge'])).code).toBe(EXIT.usage);
  });

  it('a limit deleted from person.toml by hand still applies, and the mismatch is recorded', async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--limit', 'max_parallel=2']);
    const file = path.join(home, 'persons', 'ana', 'person.toml');
    expect(readFileSync(file, 'utf8')).toContain('max_parallel = 2  # set by you');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^max_parallel = .*\n/m, ''));
    const status = await cli(home, ['status']);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toMatch(
      /ana: mismatch: max_parallel: the file's copy says nothing; antctl's own record holds 2, which is what applies/,
    );
    expect(await limits(home, 'ana')).toEqual({ max_parallel: 2 });
    // Reads show it; the next command that records your colony records it (P20 phase 2).
    expect((await cli(home, ['history', 'persons/ana/person.toml'])).code).toBe(0);
    const ledger = await core(home);
    try {
      const [mismatch] = await ledger.history({ type: LIMIT_EVENTS.mismatch });
      expect(mismatch).toMatchObject({
        actor: 'core',
        body: {
          target: 'person:ana',
          file: 'persons/ana/person.toml',
          differences: [{ key: 'max_parallel', copy: null, ledger: 2 }],
        },
      });
    } finally {
      await ledger.close();
    }
    // The next change rewrites the copy.
    expect((await cli(home, ['limit', 'set', 'ana', 'max_effort', 'high'])).code).toBe(0);
    expect(readFileSync(file, 'utf8')).toMatch(/max_parallel = 2 {2}# set by you/);
  });

  it('allowed_vendors deleted from project.toml by hand still applies; loosening it takes your code (FR-08.22, FR-08.20)', async () => {
    const home = await fleet();
    expect((await cli(home, ['project', 'add', 'shop', tempDir()])).code).toBe(0);
    const set = await cli(home, ['limit', 'set', 'shop', 'allowed_vendors', 'anthropic']);
    expect(set.code, set.stderr).toBe(0);
    const file = path.join(home, 'team', 'projects', 'shop', 'project.toml');
    expect(readFileSync(file, 'utf8')).toMatch(
      /^allowed_vendors = \["anthropic"\] {2}# a readable copy: set by you$/m,
    );
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^allowed_vendors = .*\n/m, ''));
    const status = await cli(home, ['status', '--full', '--json']);
    const projects = (JSON.parse(status.stdout) as { projects: unknown[] }).projects;
    expect(projects).toEqual([
      expect.objectContaining({
        name: 'shop',
        limits: [expect.objectContaining({ key: 'allowed_vendors', value: ['anthropic'] })],
        mismatch: [{ key: 'allowed_vendors', copy: null, ledger: ['anthropic'] }],
      }),
    ]);
    expect((await cli(home, ['history', 'team/projects/shop/project.toml'])).code).toBe(0);
    const ledger = await core(home);
    try {
      expect(await ledger.history({ type: LIMIT_EVENTS.mismatch })).toEqual([
        expect.objectContaining({ body: expect.objectContaining({ target: 'project:shop' }) }),
      ]);
    } finally {
      await ledger.close();
    }
    // Adding a vendor is loosening one you set (FR-08.22).
    const loosen = await cli(home, ['limit', 'set', 'shop', 'allowed_vendors', 'anthropic,openai']);
    expect(loosen.code).toBe(EXIT.refused);
    expect(loosen.stderr).toMatch(/not confirmed: stdin and stdout aren't both a terminal/);
    expect(loosen.stderr).toContain('antctl limit set shop allowed_vendors anthropic,openai');
    const confirmed = await typed(home, [
      'limit',
      'set',
      'shop',
      'allowed_vendors',
      'anthropic,openai',
    ]);
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(confirmed.stdout).toMatch(
      /loosen allowed_vendors on project:shop from \["anthropic"\], set by you/,
    );
    expect(readFileSync(file, 'utf8')).toMatch(/^allowed_vendors = \["anthropic", "openai"\]/m);
  });

  it('a limit.set row edited in the database makes the next read fail, naming the row (FR-12.14)', async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--limit', 'max_effort=low']);
    const ledger = await core(home);
    let seq: number;
    try {
      seq = (await ledger.history({ type: LIMIT_EVENTS.set }))[0]!.seq;
    } finally {
      await ledger.close();
    }
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(ledgerFile(home));
    try {
      db.prepare('UPDATE history SET body = replace(body, \'"low"\', \'"max"\') WHERE seq = ?').run(
        seq,
      );
    } finally {
      db.close();
    }
    const result = await cli(home, ['status', 'ana']);
    expect(result.code).toBe(EXIT.failed);
    expect(result.stderr).toMatch(
      new RegExp(`limit row #${seq} \\(.*limit.set\\) doesn't match its checksum.*ledger verify`),
    );
    expect((await cli(home, ['limit', 'set', 'ana', 'max_effort', 'medium'])).code).toBe(
      EXIT.failed,
    );
  });
});

describe('the limited agent and its creator (FR-03.05, FR-03.06, FR-03.07)', () => {
  it("refuses a run of A removing or loosening A's own limit, and records it", async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--limit', 'max_effort=high']);
    const asAna = await runOf(home, 'ana');
    const remove = await cli(home, ['limit', 'remove', 'ana', 'max_effort'], asAna);
    expect(remove.code).toBe(EXIT.refused);
    expect(remove.stderr).toMatch(/person:ana can't remove its own limit/);
    const loosen = await cli(home, ['limit', 'set', 'ana', 'max_effort', 'max'], asAna);
    expect(loosen.code).toBe(EXIT.refused);
    // It may tighten its own.
    const tighten = await cli(home, ['limit', 'set', 'ana', 'max_effort', 'medium'], asAna);
    expect(tighten.code, tighten.stderr).toBe(0);
    expect(await limits(home, 'ana')).toEqual({ max_effort: 'medium' });
    expect(await refusals(home)).toEqual([
      expect.objectContaining({
        by: expect.stringMatching(/^run:/),
        target: 'person:ana',
        key: 'max_effort',
        attempted: 'remove',
      }),
      expect.objectContaining({ attempted: 'set', value: 'max' }),
    ]);
  });

  it('creations inherit; a looser ask, and a creator that may not create, are refused and recorded', async () => {
    const home = await fleet();
    await person(home, 'ana', {}, [
      '--limit',
      'max_effort=high',
      '--limit',
      'allowed_lanes=claude-code/*',
      '--limit',
      'max_depth=2',
      '--limit',
      'max_parallel=2',
    ]);
    const asAna = await runOf(home, 'ana');
    await person(home, 'bo', asAna, ['--limit', 'max_effort=medium']);
    expect(await limits(home, 'bo')).toEqual({
      allowed_lanes: ['claude-code/*'],
      max_depth: 1,
      max_effort: 'medium',
    });
    const status = JSON.parse((await cli(home, ['status', 'bo', '--json'])).stdout) as {
      limits: { key: string; setter: string; inheritedFrom?: string }[];
      treeLimits: unknown[];
    };
    expect(status.limits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'allowed_lanes',
          setter: 'person:ana',
          inheritedFrom: 'person:ana',
        }),
        expect.objectContaining({ key: 'max_effort', setter: 'person:ana' }),
      ]),
    );
    // max_parallel stays one limit on ana, shown on bo's copy as a comment.
    expect(status.treeLimits).toEqual([
      { key: 'max_parallel', value: 2, on: 'person:ana', setter: 'you' },
    ]);
    const toml = readFileSync(path.join(home, 'persons', 'bo', 'person.toml'), 'utf8');
    expect(toml).toContain(
      '# max_parallel = 2  (on person:ana, counted with everything it created)',
    );
    const looser = await cli(
      home,
      ['create', 'person', 'cy', '--lane', 'claude-code/haiku', '--limit', 'max_effort=max'],
      asAna,
    );
    expect(looser.code).toBe(EXIT.refused);
    expect(looser.stderr).toMatch(/max_effort = "max" is looser than what person:ana passes on/);
    // Its run can't loosen bo past itself, even as bo's setter (FR-03.06).
    const past = await cli(home, ['limit', 'set', 'bo', 'max_effort', 'max'], asAna);
    expect(past.code).toBe(EXIT.refused);
    expect(past.stderr).toMatch(/looser than person:ana, which created it/);
    const upTo = await cli(home, ['limit', 'set', 'bo', 'max_effort', 'high'], asAna);
    expect(upTo.code, upTo.stderr).toBe(0);
    // can_create_persons = false (FR-03.12).
    expect((await cli(home, ['limit', 'set', 'ana', 'can_create_persons', 'false'])).code).toBe(0);
    const refused = await cli(
      home,
      ['create', 'person', 'dee', '--lane', 'claude-code/haiku'],
      asAna,
    );
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toMatch(/person:ana may not create persons or processes/);
    expect(await refusals(home)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'can_create_persons', attempted: 'create person dee' }),
        expect.objectContaining({ key: 'max_effort', attempted: 'create person cy' }),
      ]),
    );
  });

  it('A may remove a limit A set on its creation; one you set needs your code', async () => {
    const home = await fleet();
    await person(home, 'ana');
    const asAna = await runOf(home, 'ana');
    await person(home, 'bo', asAna, ['--limit', 'max_parallel=3']);
    expect((await cli(home, ['limit', 'set', 'bo', 'max_effort', 'low'])).code).toBe(0);
    const byAna = await cli(home, ['limit', 'remove', 'bo', 'max_parallel'], asAna);
    expect(byAna.code, byAna.stderr).toBe(0);
    const yours = await cli(home, ['limit', 'remove', 'bo', 'max_effort'], asAna);
    expect(yours.code).toBe(EXIT.refused);
    expect(yours.stderr).toMatch(/only the one who set max_effort \(you\) or you may remove it/);
    // You, from your terminal: a wrong code, then the right one.
    const wrong = await typed(home, ['limit', 'remove', 'bo', 'max_effort'], () => 'AAAA');
    expect(wrong.code).toBe(EXIT.refused);
    expect(wrong.stderr).toMatch(/the code didn't match/);
    expect(await limits(home, 'bo')).toEqual({ max_effort: 'low' });
    // Under an agent tool, a terminal isn't yours: the adapters name their programs (FR-03.07).
    const underTool = await typed(
      home,
      ['limit', 'remove', 'bo', 'max_effort'],
      undefined,
      'claude.exe',
    );
    expect(underTool.code).toBe(EXIT.refused);
    expect(underTool.stderr).toMatch(/runs under claude.exe .*an agent tool/);
    const right = await typed(home, ['limit', 'remove', 'bo', 'max_effort']);
    expect(right.code, right.stderr).toBe(0);
    expect(right.stdout).toMatch(/remove max_effort = "low", set by you from person:bo/);
    expect(await limits(home, 'bo')).toEqual({});
    const ledger = await core(home);
    try {
      const removed = await ledger.history({ type: LIMIT_EVENTS.removed });
      expect(removed.map((row) => [row.actor.split(':')[0], row.origin])).toEqual([
        ['run', 'agent'],
        ['owner', 'you'],
      ]);
    } finally {
      await ledger.close();
    }
  });

  it("tightening A cascades to A's creations, and loosening A doesn't", async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--limit', 'max_effort=max']);
    const asAna = await runOf(home, 'ana');
    await person(home, 'bo', asAna);
    const asBo = await runOf(home, 'bo');
    await person(home, 'cy', asBo, ['--limit', 'max_effort=low']);
    await person(home, 'dee', asBo);
    const tighten = await cli(home, ['limit', 'set', 'ana', 'max_effort', 'medium']);
    expect(tighten.code, tighten.stderr).toBe(0);
    expect(tighten.stdout).toMatch(/and on person:bo, which it created/);
    expect(tighten.stdout).toMatch(/and on person:dee/);
    expect(tighten.stdout).not.toMatch(/person:cy/);
    for (const [name, value] of [
      ['bo', 'medium'],
      ['cy', 'low'],
      ['dee', 'medium'],
    ] as const) {
      expect(await limits(home, name), name).toEqual({ max_effort: value });
    }
    const ledger = await core(home);
    try {
      const rows = await ledger.history({ type: LIMIT_EVENTS.set });
      const first = rows.find(
        (row) =>
          (row.body as { target: string }).target === 'person:ana' &&
          (row.body as { value: string }).value === 'medium',
      )!;
      const cascaded = rows.filter((row) => (row.body as { via?: string }).via === first.id);
      expect(cascaded.map((row) => row.body)).toEqual([
        expect.objectContaining({
          target: 'person:bo',
          setter: 'you',
          inherited_from: 'person:ana',
        }),
        expect.objectContaining({
          target: 'person:dee',
          setter: 'you',
          inherited_from: 'person:bo',
        }),
      ]);
    } finally {
      await ledger.close();
    }
    expect(readFileSync(path.join(home, 'persons', 'dee', 'person.toml'), 'utf8')).toContain(
      'max_effort = "medium"  # set by you, copied from person:bo',
    );
    const loosen = await typed(home, ['limit', 'set', 'ana', 'max_effort', 'high']);
    expect(loosen.code, loosen.stderr).toBe(0);
    expect(loosen.stdout).not.toMatch(/and on/);
    expect(await limits(home, 'bo')).toEqual({ max_effort: 'medium' });
  });
});

describe('the readable copy (P05 point 0.10)', () => {
  it('rewrites only the [limits] table, keeping the rest and the next table', () => {
    const text = [
      'default_lane = "a/b"  # mine',
      '',
      '[limits]',
      'max_effort = "low"  # set by you',
      '# budget = 20  (on person:x, counted with everything it created)',
      '',
      '# about the next one',
      '[grants]',
      'credentials = []',
      '',
    ].join('\n');
    const next = replaceTable(text, 'limits', ['max_depth = 1  # set by you'], 'person.toml');
    expect(next).toBe(
      [
        'default_lane = "a/b"  # mine',
        '',
        '[limits]',
        'max_depth = 1  # set by you',
        '',
        '# about the next one',
        '[grants]',
        'credentials = []',
        '',
      ].join('\n'),
    );
    expect(replaceTable('a = 1\n', 'limits', [], 'x.toml')).toBe('a = 1\n\n[limits]\n');
  });

  it('a hand edit that only adds a limit to the copy changes nothing', async () => {
    const home = await fleet();
    await person(home, 'ana');
    const file = path.join(home, 'persons', 'ana', 'person.toml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}max_effort = "low"\n`);
    expect(await limits(home, 'ana')).toEqual({});
    expect((await cli(home, ['history', 'persons/ana/person.toml'])).code).toBe(0);
    const ledger = await openLedger(ledgerFile(home), { caller: localCaller() });
    try {
      expect(await ledger.history({ type: LIMIT_EVENTS.mismatch })).toHaveLength(1);
    } finally {
      await ledger.close();
    }
  });
});
