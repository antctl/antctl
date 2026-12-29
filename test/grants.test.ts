// P05 phase 5: grants, restore and scrub (FR-03.17–FR-03.20, FR-05.12, FR-07.03, FR-07.05,
// FR-07.12, FR-01.09, FR-12.16, FR-12.26; ADR-0012 §3, §7, §8, ADR-0009 §9): grants as checked
// rows with who gave each, who may give and take them back, running as a person, taking a grant
// back ending the runs that hold it, readable copies with their mismatches, and a restore that
// keeps the current limits, grants and registry.
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller, type RunIdentity } from '../src/cli/caller.js';
import { EXIT } from '../src/errors.js';
import { decideGive, decideRevoke } from '../src/grants/rules.js';
import { ledgerFile } from '../src/home/home.js';
import { localDate } from '../src/ledger/backups.js';
import {
  GRANT_EVENTS,
  LIMIT_EVENTS,
  REGISTRY_EVENTS,
  openLedger,
  type Ledger,
} from '../src/ledger/ledger.js';
import { RUN_TOKEN_ENV, NO_DISK_WAIT_ENV } from '../src/name.js';
import { isAlive, startTimes } from '../src/proc/start-time.js';
import { tokenForTurn } from '../src/runs/token.js';
import { cli, folder } from './work-helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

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

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

interface FakeRun {
  env: NodeJS.ProcessEnv;
  run: string;
  token: string;
  child?: ChildProcess;
}

/**
 * A live run of agent `ref` (a `wake` run of a person, a `process` run of a process) and the
 * token its calls carry; with `live`, a long-running stand-in process recorded as its agent.
 */
async function runOf(home: string, ref: string, live = false): Promise<FakeRun> {
  const ledger = await core(home);
  try {
    const kind = ref.startsWith('person:') ? 'wake' : 'process';
    const task =
      kind === 'process'
        ? await ledger
            .as(coreCaller())
            .createTask({ kind: 'check', title: 't', lane: 'claude-code/haiku' })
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
    const out: FakeRun = { env: { [RUN_TOKEN_ENV]: token }, run: run.id, token };
    if (live) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      children.push(child);
      const pid = child.pid!;
      const startedAt = (await startTimes([pid])).get(pid)!;
      await ledger.recordProcess(run.id, 1, { pid, startedAt });
      out.child = child;
    }
    return out;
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

/** A process `name` reporting to you, fired by messages. */
async function processNamed(
  home: string,
  name: string,
  env: NodeJS.ProcessEnv = {},
  extra: string[] = [],
): Promise<void> {
  const files = path.join(home, '..', `${name}-files`);
  await import('node:fs').then((fs) => fs.mkdirSync(files, { recursive: true }));
  writeFileSync(path.join(files, 'process.md'), '# Check the queue\n');
  await ok(
    home,
    ['create', 'process', name, '--report-to', 'you', '--messages', '--files', files, ...extra],
    env,
  );
}

interface Shown {
  grants: { kind: string; name: string; giver: string; through?: string }[];
  mismatch: { key: string; copy: unknown; ledger: unknown }[];
  limits: { key: string; value: unknown }[];
  state: string;
  held?: { person: string };
}

async function shown(home: string, name: string): Promise<Shown> {
  const result = await cli(home, ['status', name, '--json']);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Shown;
}

const grants = async (home: string, name: string): Promise<string[]> =>
  (await shown(home, name)).grants.map(
    (grant) =>
      `${grant.kind} ${grant.name} by ${grant.giver}${grant.through ? ` via ${grant.through}` : ''}`,
  );

async function rows(home: string, type: string): Promise<Record<string, unknown>[]> {
  const ledger = await core(home);
  try {
    return (await ledger.history({ type })).map((row) => row.body as Record<string, unknown>);
  } finally {
    await ledger.close();
  }
}

describe('who may give or take back a grant (FR-03.19, FR-03.20, P05 point 0.11)', () => {
  const credential = (actor: Parameters<typeof decideGive>[0]['actor'], actorHolds = false) =>
    decideGive({ kind: 'credential', name: 'npm', target: 'person:bo', actor, actorHolds });
  it('is decided by holder, receiver and the person run as', () => {
    expect(credential('you')).toEqual({ kind: 'allowed' });
    expect(credential('person:ana', true)).toEqual({ kind: 'allowed' });
    expect(credential('person:ana')).toMatchObject({ kind: 'refused', why: /doesn't hold/ });
    expect(credential('person:bo', true)).toMatchObject({ kind: 'refused', why: /itself/ });
    expect(credential(null)).toMatchObject({ kind: 'refused' });
    const as = (actor: string, target = 'process:p') =>
      decideGive({
        kind: 'as',
        name: 'bo',
        target,
        actor: actor as 'you',
        actorHolds: false,
        person: { ref: 'person:bo', creator: 'person:ana' },
      });
    expect(as('you')).toEqual({ kind: 'allowed' });
    expect(as('person:bo')).toEqual({ kind: 'allowed' });
    expect(as('person:ana')).toEqual({ kind: 'allowed' });
    expect(as('person:cy')).toMatchObject({ kind: 'refused', why: /only you, person:bo/ });
    expect(as('you', 'person:dee')).toMatchObject({ kind: 'refused', why: /only to a process/ });
    const given = {
      kind: 'credential' as const,
      name: 'npm',
      giver: 'person:ana' as const,
      row: 'r',
      at: 'now',
    };
    expect(decideRevoke('person:ana', given)).toEqual({ kind: 'allowed' });
    expect(decideRevoke('you', given)).toEqual({ kind: 'allowed' });
    expect(decideRevoke('person:bo', given)).toMatchObject({ kind: 'refused', why: /person:ana/ });
    expect(decideRevoke('you', undefined)).toEqual({ kind: 'same' });
  });
});

describe('grants (FR-03.18, FR-03.19, FR-05.12, FR-07.05)', () => {
  it('are rows with who gave each; status and the readable copy show them', async () => {
    const home = await fleet();
    await person(home, 'ana');
    const out = await ok(home, ['grant', 'ana', 'credential', 'deploy-token']);
    expect(out).toMatch(/gave credential deploy-token to person:ana \(row #\d+\)/);
    await ok(home, ['grant', 'ana', 'site', 'github.com']);
    expect(await ok(home, ['grant', 'ana', 'site', 'github.com'])).toMatch(/already/);
    expect(await grants(home, 'ana')).toEqual([
      'credential deploy-token by you',
      'site github.com by you',
    ]);
    const text = (await cli(home, ['status', 'ana'])).stdout;
    expect(text).toMatch(/grants:\n {4}credential deploy-token \(given by you\)/);
    const toml = readFileSync(path.join(home, 'persons', 'ana', 'person.toml'), 'utf8');
    expect(toml).toContain('credentials = ["deploy-token"]  # deploy-token given by you\n');
    expect(toml).toContain('sites = ["github.com"]  # github.com given by you\n');
    expect(await rows(home, GRANT_EVENTS.given)).toEqual([
      { agent: 'person:ana', kind: 'credential', name: 'deploy-token', giver: 'you' },
      { agent: 'person:ana', kind: 'site', name: 'github.com', giver: 'you' },
    ]);
    const bad = await cli(home, ['grant', 'ana', 'site', 'https://x.com']);
    expect(bad.code).toBe(EXIT.usage);
    expect((await cli(home, ['grant', 'ana', 'token', 'x'])).code).toBe(EXIT.usage);
  });

  it('a credential or site added to person.toml by hand gives nothing, and the mismatch is recorded', async () => {
    const home = await fleet();
    await person(home, 'ana');
    const file = path.join(home, 'persons', 'ana', 'person.toml');
    writeFileSync(
      file,
      readFileSync(file, 'utf8')
        .replace('credentials = []', 'credentials = ["deploy-token"]')
        .replace('sites = []', 'sites = ["github.com"]'),
    );
    const status = await shown(home, 'ana');
    expect(status.grants).toEqual([]);
    expect(status.mismatch).toEqual([
      { key: 'grants.credentials', copy: ['deploy-token'], ledger: [] },
      { key: 'grants.sites', copy: ['github.com'], ledger: [] },
    ]);
    // Reads show it; the next command that records your colony records it (P20 phase 2).
    expect((await cli(home, ['history', 'persons/ana/person.toml'])).code).toBe(0);
    expect(await rows(home, LIMIT_EVENTS.mismatch)).toEqual([
      expect.objectContaining({ target: 'person:ana', differences: status.mismatch }),
    ]);
    // The next grant rewrites the copy from the ledger.
    await ok(home, ['grant', 'ana', 'credential', 'npm']);
    expect(readFileSync(file, 'utf8')).toMatch(/credentials = \["npm"\].*\nsites = \[\]\n/);
  });

  it("refuses a run granting itself anything, or something it doesn't hold, and records it", async () => {
    const home = await fleet();
    await person(home, 'ana');
    await person(home, 'bo');
    const asAna = (await runOf(home, 'person:ana')).env;
    for (const [kind, name] of [
      ['credential', 'deploy-token'],
      ['site', 'github.com'],
    ]) {
      const self = await cli(home, ['grant', 'ana', kind!, name!], asAna);
      expect(self.code).toBe(EXIT.refused);
      expect(self.stderr).toMatch(/person:ana can't grant itself anything/);
      const notHeld = await cli(home, ['grant', 'bo', kind!, name!], asAna);
      expect(notHeld.code).toBe(EXIT.refused);
      expect(notHeld.stderr).toMatch(new RegExp(`person:ana doesn't hold ${kind} ${name}`));
    }
    // Once ana holds it, she may give it on.
    await ok(home, ['grant', 'ana', 'credential', 'deploy-token']);
    await ok(home, ['grant', 'bo', 'credential', 'deploy-token'], asAna);
    expect(await grants(home, 'bo')).toEqual(['credential deploy-token by person:ana']);
    // Only its giver, or you, takes it back.
    await ok(home, ['grant', 'ana', 'site', 'github.com']);
    await ok(home, ['grant', 'bo', 'site', 'github.com'], asAna);
    await person(home, 'cy');
    const asCy = (await runOf(home, 'person:cy')).env;
    const notGiver = await cli(home, ['revoke', 'bo', 'credential', 'deploy-token'], asCy);
    expect(notGiver.code).toBe(EXIT.refused);
    expect(notGiver.stderr).toMatch(/only the one who gave credential deploy-token \(person:ana\)/);
    await ok(home, ['revoke', 'bo', 'credential', 'deploy-token'], asAna);
    await ok(home, ['revoke', 'bo', 'site', 'github.com']);
    expect(await grants(home, 'bo')).toEqual([]);
    expect(await ok(home, ['revoke', 'bo', 'site', 'github.com'])).toMatch(/nothing to take back/);
    const refused = await rows(home, GRANT_EVENTS.refused);
    expect(refused).toEqual([
      expect.objectContaining({
        by: expect.stringMatching(/^run:/),
        agent: 'person:ana',
        attempted: 'grant',
      }),
      expect.objectContaining({ agent: 'person:bo', kind: 'credential', attempted: 'grant' }),
      expect.objectContaining({ agent: 'person:ana', kind: 'site' }),
      expect.objectContaining({ agent: 'person:bo', kind: 'site' }),
      expect.objectContaining({ agent: 'person:bo', attempted: 'revoke' }),
    ]);
  });

  it("refuses a creation asking for a credential or site its creator doesn't hold (FR-14.08)", async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--credential', 'npm']);
    expect(await grants(home, 'ana')).toEqual(['credential npm by you']);
    const asAna = (await runOf(home, 'person:ana')).env;
    const site = await cli(
      home,
      ['create', 'person', 'bo', '--lane', 'claude-code/haiku', '--site', 'github.com'],
      asAna,
    );
    expect(site.code).toBe(EXIT.refused);
    expect(site.stderr).toMatch(/person:ana doesn't hold site github.com/);
    const files = path.join(home, '..', 'p-files');
    await import('node:fs').then((fs) => fs.mkdirSync(files, { recursive: true }));
    writeFileSync(path.join(files, 'process.md'), '# Flow\n');
    const credential = await cli(
      home,
      [
        'create',
        'process',
        'p',
        '--report-to',
        'you',
        '--messages',
        '--files',
        files,
        '--credential',
        'deploy-token',
      ],
      asAna,
    );
    expect(credential.code).toBe(EXIT.refused);
    expect(credential.stderr).toMatch(/doesn't hold credential deploy-token/);
    expect(await rows(home, GRANT_EVENTS.refused)).toEqual([
      expect.objectContaining({ attempted: 'create person bo', kind: 'site' }),
      expect.objectContaining({ attempted: 'create process p', kind: 'credential' }),
    ]);
    // Nothing was created: both names are free.
    await person(home, 'bo', asAna, ['--credential', 'npm']);
    expect(await grants(home, 'bo')).toEqual(['credential npm by person:ana']);
    expect(readFileSync(path.join(home, 'persons', 'bo', 'person.toml'), 'utf8')).toContain(
      'credentials = ["npm"]  # npm given by person:ana',
    );
  });

  it("refuses a credential outside credentials.toml's scope, even from you (FR-07.03)", async () => {
    const home = await fleet();
    writeFileSync(
      path.join(home, 'credentials.toml'),
      '[deploy-token]\nenv = "DEPLOY_TOKEN"\npersons = ["ana"]\n',
    );
    await person(home, 'ana');
    await person(home, 'bo');
    await ok(home, ['grant', 'ana', 'credential', 'deploy-token']);
    const outside = await cli(home, ['grant', 'bo', 'credential', 'deploy-token']);
    expect(outside.code).toBe(EXIT.refused);
    expect(outside.stderr).toMatch(/credentials.toml gives deploy-token only to ana/);
    // A name with no entry goes to anyone.
    await ok(home, ['grant', 'bo', 'credential', 'npm']);
    writeFileSync(path.join(home, 'credentials.toml'), '[deploy-token]\nvalue = "secret"\n');
    const broken = await cli(home, ['grant', 'bo', 'credential', 'npm2']);
    expect(broken.code).toBe(EXIT.failed);
    expect(broken.stderr).toMatch(/credentials.toml/);
  });
});

describe('running as a person (FR-01.09)', () => {
  it('as_person written by hand has no effect; only you, the person or its creator may grant it', async () => {
    const home = await fleet();
    await person(home, 'ana');
    const asAna = (await runOf(home, 'person:ana')).env;
    await person(home, 'bo', asAna, []);
    await person(home, 'cy');
    await processNamed(home, 'morning');
    const file = path.join(home, 'processes', 'morning', 'process.toml');
    writeFileSync(file, `as_person = "bo"\n${readFileSync(file, 'utf8')}`);
    const byHand = await shown(home, 'morning');
    expect(byHand.grants).toEqual([]);
    expect(byHand.mismatch).toEqual([{ key: 'as_person', copy: 'bo', ledger: null }]);
    const asCy = (await runOf(home, 'person:cy')).env;
    const cy = await cli(home, ['grant', 'morning', 'as', 'bo'], asCy);
    expect(cy.code).toBe(EXIT.refused);
    expect(cy.stderr).toMatch(/only you, person:bo or its creator \(person:ana\)/);
    const toPerson = await cli(home, ['grant', 'cy', 'as', 'bo']);
    expect(toPerson.code).toBe(EXIT.refused);
    expect(toPerson.stderr).toMatch(/only to a process/);
    // Bo's creator may.
    await ok(home, ['grant', 'morning', 'as', 'bo'], asAna);
    expect(readFileSync(file, 'utf8')).toMatch(
      /^as_person = "bo" {2}# a readable copy: given by person:ana$/m,
    );
    const twice = await cli(home, ['grant', 'morning', 'as', 'cy']);
    expect(twice.code).toBe(EXIT.refused);
    expect(twice.stderr).toMatch(/runs as bo already/);
    // Bo itself may let another process run as it.
    await processNamed(home, 'evening');
    const asBo = (await runOf(home, 'person:bo')).env;
    await ok(home, ['grant', 'evening', 'as', 'bo'], asBo);
  });

  it("a process running as a person holds that person's credentials and may give them on", async () => {
    const home = await fleet();
    await person(home, 'bo', {}, ['--credential', 'deploy-token']);
    await processNamed(home, 'morning', {}, ['--as', 'bo']);
    expect(await grants(home, 'morning')).toEqual([
      'as bo by you',
      'credential deploy-token by you via person:bo',
    ]);
    expect(readFileSync(path.join(home, 'processes', 'morning', 'process.toml'), 'utf8')).toContain(
      '# and through person:bo, which it runs as: credential deploy-token',
    );
    // A later grant to bo shows on the process's copy too.
    await ok(home, ['grant', 'bo', 'site', 'github.com']);
    expect(readFileSync(path.join(home, 'processes', 'morning', 'process.toml'), 'utf8')).toContain(
      'credential deploy-token, site github.com',
    );
    const asMorning = (await runOf(home, 'process:morning')).env;
    await person(home, 'helper', asMorning, ['--credential', 'deploy-token']);
    expect(await grants(home, 'helper')).toEqual(['credential deploy-token by process:morning']);
    const person_ = await cli(home, [
      'create',
      'person',
      'x',
      '--lane',
      'claude-code/haiku',
      '--as',
      'bo',
    ]);
    expect(person_.code).toBe(EXIT.usage);
  });
});

describe('taking a grant back ends the runs that hold it (FR-03.20, FR-07.12)', () => {
  it('ends a live run revoked with its token, and stops its agent process', async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--credential', 'deploy-token']);
    await processNamed(home, 'morning', {}, ['--as', 'ana']);
    const ana = await runOf(home, 'person:ana', true);
    const morning = await runOf(home, 'process:morning', true);
    await person(home, 'other');
    const bystander = await runOf(home, 'person:other', true);
    const out = await ok(home, ['revoke', 'ana', 'credential', 'deploy-token']);
    expect(out).toContain(`ended run ${ana.run}, which held it: revoked`);
    expect(out).toContain(`ended run ${morning.run}, which held it: revoked`);
    expect(out).not.toContain(bystander.run);
    const ledger = await core(home);
    try {
      for (const one of [ana, morning]) {
        expect(await ledger.run(one.run)).toMatchObject({ state: 'ended', endReason: 'revoked' });
        expect(await ledger.verifyToken(one.token)).toBeUndefined();
      }
      expect((await ledger.run(bystander.run))?.state).toBe('running');
      const morningRun = await ledger.run(morning.run);
      // A revoked run's task is queued for a new run without what was taken away (ADR-0022).
      expect((await ledger.task(morningRun!.task!))?.state).toBe('queued');
      const ended = await ledger.history({ type: 'run.ended' });
      expect(ended.at(-1)?.body).toMatchObject({
        reason: 'revoked',
        why: 'credential deploy-token was taken back from person:ana',
      });
    } finally {
      await ledger.close();
    }
    for (const one of [ana, morning]) {
      const pid = one.child!.pid!;
      await expect
        .poll(async () => isAlive({ pid, startedAt: (await startTimes([pid])).get(pid) ?? 0 }), {
          timeout: 10_000,
        })
        .toBe(false);
    }
    // Its next call is refused: the token is gone.
    expect((await cli(home, ['status'], ana.env)).code).not.toBe(0);
    // Taking back `as` ends the process's runs.
    const again = await runOf(home, 'process:morning');
    const as = await ok(home, ['revoke', 'morning', 'as', 'ana']);
    expect(as).toContain(`ended run ${again.run}`);
    expect(await grants(home, 'morning')).toEqual([]);
  });
});

describe('restore, reanchor and scrub keep limits and grants (FR-03.17, FR-12.16, FR-12.26)', () => {
  it('after restoring a snapshot from before, the limit holds, the credential stays revoked and the person is known', async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--credential', 'deploy-token']);
    await ok(home, ['ledger', 'snapshot']);
    // Then: a limit set, a credential revoked, a person created.
    await ok(home, ['limit', 'set', 'ana', 'max_effort', 'low']);
    await ok(home, ['revoke', 'ana', 'credential', 'deploy-token']);
    await person(home, 'bo', {}, ['--site', 'github.com']);
    const restored = await ok(home, ['ledger', 'restore', localDate(new Date())]);
    expect(restored).toMatch(
      /kept 4 limit, grant and registry row\(s\) written since the snapshot/,
    );
    const ana = await shown(home, 'ana');
    expect(ana.limits).toEqual([expect.objectContaining({ key: 'max_effort', value: 'low' })]);
    expect(ana.grants).toEqual([]);
    expect(ana.mismatch).toEqual([]);
    expect((await shown(home, 'bo')).state).toBe('ready');
    expect(await grants(home, 'bo')).toEqual(['site github.com by you']);
    const ledger = await core(home);
    try {
      const created = (await ledger.history({ type: REGISTRY_EVENTS.personCreated })).at(-1)!;
      expect(created.actor).toBe('core');
      expect(created.body).toMatchObject({
        name: 'bo',
        restored: { actor: 'local', id: expect.any(String), at: expect.any(String) },
      });
      expect((await ledger.agent('bo'))?.createdAt).toBe(
        (created.body as { restored: { at: string } }).restored.at,
      );
      expect((await ledger.verify({ full: true })).ok).toBe(true);
    } finally {
      await ledger.close();
    }
    // A second restore of the same snapshot copies nothing twice.
    const again = await ok(home, ['ledger', 'restore', localDate(new Date())]);
    expect(again).toMatch(/kept 4 limit/);
    expect(await grants(home, 'bo')).toEqual(['site github.com by you']);
    expect((await rows(home, REGISTRY_EVENTS.personCreated)).map((row) => row.name)).toEqual([
      'ana',
      'bo',
    ]);
    // Reanchoring changes none of it.
    await ok(home, ['ledger', 'reanchor', '--reason', 'checked by hand']);
    expect((await shown(home, 'ana')).limits).toHaveLength(1);
  });

  it('a scrub of a limit or grant row is refused', async () => {
    const home = await fleet();
    await person(home, 'ana', {}, ['--limit', 'max_effort=low', '--credential', 'npm']);
    const ledger = await core(home);
    let ids: string[];
    try {
      ids = [
        (await ledger.history({ type: LIMIT_EVENTS.set }))[0]!.id,
        (await ledger.history({ type: GRANT_EVENTS.given }))[0]!.id,
      ];
    } finally {
      await ledger.close();
    }
    for (const id of ids) {
      const scrub = await cli(home, ['ledger', 'scrub', id]);
      expect(scrub.code).toBe(EXIT.refused);
      expect(scrub.stderr).toMatch(/holds no text/);
    }
  });
});
