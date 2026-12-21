// P08 phase 3: the credentials store (FR-07.01–FR-07.04, FR-07.13, FR-15.12; ADR-0012 §1–2; P08
// point 0.6): `antctl credential set` from a hidden prompt only, into a fake store (no test here
// touches your real credentials), the `credential.set` row with no value, `credentials.toml`'s
// `--env` and `--encoding`, every known name read in one store call, encodings round-tripping, the
// environment as the labelled fallback, and doctor's section.
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import {
  EnvironmentStore,
  decodeValue,
  encodeValue,
  openCredentialStore,
  readCredentials,
  type CredentialStore,
} from '../src/credentials/store.js';
import { CredentialValues, knownCredentials } from '../src/credentials/values.js';
import { reachDetails } from '../src/agents/reach.js';
import { checkCredentials, OWN_USER } from '../src/doctor/credentials.js';
import { EXIT } from '../src/errors.js';
import { readCredentials as readEntries } from '../src/grants/credentials.js';
import { ledgerFile } from '../src/home/home.js';
import { CREDENTIAL_EVENTS, openLedger } from '../src/ledger/ledger.js';
import { COMMAND } from '../src/name.js';
import { LANES, liveRun, ok } from './goal-helpers.js';
import { FakeStore } from './fake-store.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

interface Call {
  code: number;
  stdout: string;
  stderr: string;
  prompts: string[];
}

/** `antctl <argv>` in this process, as your terminal with `typed` at the hidden prompt. */
async function run(
  home: string,
  argv: string[],
  store: CredentialStore,
  options: { typed?: string | undefined; terminal?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<Call> {
  const call: Call = { code: 0, stdout: '', stderr: '', prompts: [] };
  const io: Io = {
    stdout: (text) => void (call.stdout += text),
    stderr: (text) => void (call.stderr += text),
    env: options.env ?? {},
    cwd: home,
    homedir: tempDir(),
    isTerminal: options.terminal ?? true,
    readSecret: (prompt) => {
      call.prompts.push(prompt);
      return Promise.resolve(options.typed);
    },
    credentialStore: () => Promise.resolve(store),
  };
  call.code = await main([...argv, '--colony', home], io);
  return call;
}

/** Every file under `dir`. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

const SECRET = 'hunter2-Pässwörd-€-7f3a9c';

describe('antctl credential set (FR-07.04, ADR-0012 §2)', () => {
  it('takes the value only from the hidden prompt, and records the name with no value (FR-07.01)', async () => {
    const home = await folder();
    const store = new FakeStore();
    const set = await run(home, ['credential', 'set', 'deploy-token'], store, { typed: SECRET });
    expect(set.code, set.stderr).toBe(0);
    expect(set.prompts).toEqual(["value of deploy-token (it isn't shown): "]);
    expect(set.stdout).toMatch(
      /^stored deploy-token in a fake store \(row #\d+\); a run that holds it gets it as deploy-token\n$/,
    );
    expect(store.bytes.get(`${COMMAND}:deploy-token`)).toBe(encodeValue(SECRET, 'utf16le'));
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const rows = await ledger.history({ type: CREDENTIAL_EVENTS.set });
      expect(rows.map((row) => [row.actor, row.body])).toEqual([
        [
          'local',
          { name: 'deploy-token', store: 'windows', env: 'deploy-token', encoding: 'utf16le' },
        ],
      ]);
      // No row of the ledger holds the value.
      expect(JSON.stringify(await ledger.history({}))).not.toContain(SECRET);
    } finally {
      await ledger.close();
    }
    // Nor does any file of the colony, the ledger's own file included.
    const forms = [Buffer.from(SECRET, 'utf8'), Buffer.from(SECRET, 'utf16le')];
    for (const file of filesUnder(home)) {
      if (statSync(file).size === 0) continue;
      const bytes = readFileSync(file);
      for (const form of forms) expect(bytes.includes(form), file).toBe(false);
    }
    // A value can't be given on the command line.
    const inline = await run(home, ['credential', 'set', 'other', SECRET], store, { typed: 'x' });
    expect(inline.code).toBe(EXIT.usage);
  });

  it('refuses without a terminal, a cancelled or empty prompt, and a run (exit 2, 2, 3)', async () => {
    const home = await folder();
    const store = new FakeStore();
    const piped = await run(home, ['credential', 'set', 'deploy-token'], store, {
      typed: SECRET,
      terminal: false,
    });
    expect(piped.code).toBe(EXIT.usage);
    expect(piped.stderr).toMatch(/typed at a hidden prompt, so this needs your terminal/);
    expect(piped.prompts).toEqual([]);
    const cancelled = await run(home, ['credential', 'set', 'deploy-token'], store, {
      typed: undefined,
    });
    expect(cancelled.code).toBe(EXIT.usage);
    expect(cancelled.stderr).toMatch(/cancelled: nothing was stored/);
    const empty = await run(home, ['credential', 'set', 'deploy-token'], store, { typed: '' });
    expect(empty.stderr).toMatch(/nothing was typed/);
    const badName = await run(home, ['credential', 'set', 'bad name'], store, { typed: SECRET });
    expect(badName.code).toBe(EXIT.usage);
    // A run's call, with its token: only you store a value.
    appendFileSync(path.join(home, 'lanes.toml'), LANES);
    await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    const live = await liveRun(home, 'person:ana');
    const byRun = await run(home, ['credential', 'set', 'deploy-token'], store, {
      typed: SECRET,
      env: live.env,
    });
    expect(byRun.code).toBe(EXIT.refused);
    expect(byRun.stderr).toMatch(/only you store a credential's value, not run:/);
    expect(store.bytes.size).toBe(0);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      expect(await ledger.history({ type: CREDENTIAL_EVENTS.set })).toEqual([]);
    } finally {
      await ledger.close();
    }
  });

  it('writes --env and --encoding into credentials.toml by their lines, keeping your comments', async () => {
    const home = await folder();
    writeFileSync(
      path.join(home, 'credentials.toml'),
      '# my credentials\n\n[deploy-token]\npersons = ["ana"]  # only ana\n',
    );
    const store = new FakeStore();
    const set = await run(
      home,
      ['credential', 'set', 'deploy-token', '--env', 'DEPLOY_TOKEN', '--encoding', 'utf8'],
      store,
      { typed: SECRET },
    );
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toMatch(/gets it as DEPLOY_TOKEN/);
    const text = readFileSync(path.join(home, 'credentials.toml'), 'utf8');
    expect(text).toBe(
      '# my credentials\n\n[deploy-token]\npersons = ["ana"]  # only ana\nenv = "DEPLOY_TOKEN"\nencoding = "utf8"\n',
    );
    expect((await readEntries(home)).get('deploy-token')).toMatchObject({
      env: 'DEPLOY_TOKEN',
      encoding: 'utf8',
    });
    expect(store.bytes.get(`${COMMAND}:deploy-token`)).toBe(encodeValue(SECRET, 'utf8'));
    // A second name with no file entry yet gets a table of its own.
    const other = await run(home, ['credential', 'set', 'api.key', '--env', 'API_KEY'], store, {
      typed: 'v',
    });
    expect(other.code, other.stderr).toBe(0);
    expect(readFileSync(path.join(home, 'credentials.toml'), 'utf8')).toContain(
      '["api.key"]\nenv = "API_KEY"\n',
    );
    const bad = await run(home, ['credential', 'set', 'x', '--encoding', 'latin1'], store, {
      typed: 'v',
    });
    expect(bad.code).toBe(EXIT.usage);
  });
});

describe('the values the serving process holds (ADR-0012 §1)', () => {
  it('reads every name the ledger knows in one store call, your environment filling in what the store lacks', async () => {
    const home = await folder();
    const store = new FakeStore();
    for (const [name, value] of [
      ['deploy-token', 'v1'],
      ['db-password', 'v2'],
    ] as const) {
      expect((await run(home, ['credential', 'set', name], store, { typed: value })).code).toBe(0);
    }
    appendFileSync(path.join(home, 'lanes.toml'), LANES);
    await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    await ok(home, ['grant', 'ana', 'credential', 'granted-only']);
    writeFileSync(path.join(home, 'credentials.toml'), '[in-file]\nenv = "IN_FILE"\n');
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      expect(
        (await knownCredentials(ledger, home, 'utf16le')).map((one) => [one.name, one.env]),
      ).toEqual([
        ['db-password', 'db-password'],
        ['deploy-token', 'deploy-token'],
        ['granted-only', 'granted-only'],
        ['in-file', 'IN_FILE'],
      ]);
      store.reads = [];
      const values = new CredentialValues(store, ledger, home, { IN_FILE: 'from-env' });
      await values.load();
      expect(store.reads).toHaveLength(1);
      expect(store.reads[0]!.map((one) => one.name)).toEqual([
        'db-password',
        'deploy-token',
        'granted-only',
        'in-file',
      ]);
      expect(Object.fromEntries(values.all())).toEqual({
        'db-password': { value: 'v2', from: 'store' },
        'deploy-token': { value: 'v1', from: 'store' },
        'in-file': { value: 'from-env', from: 'environment' },
      });
      expect(values.get('granted-only')).toBeUndefined();
    } finally {
      await ledger.close();
    }
  });

  it('round-trips a value in utf16le and utf8', async () => {
    const store = new FakeStore();
    for (const encoding of ['utf16le', 'utf8'] as const) {
      await store.write(`name-${encoding}`, SECRET, encoding);
      expect(decodeValue(encodeValue(SECRET, encoding), encoding)).toBe(SECRET);
    }
    // UTF-16LE bytes read as UTF-8 come out wrong: the encoding must match what was stored.
    const read = await store.read([
      { name: 'name-utf16le', encoding: 'utf16le', env: 'A' },
      { name: 'name-utf8', encoding: 'utf8', env: 'B' },
    ]);
    expect([...read.values()]).toEqual([SECRET, SECRET]);
    expect(decodeValue(encodeValue(SECRET, 'utf16le'), 'utf8')).not.toBe(SECRET);
  });

  it('falls back to your environment where there is no store, which stores nothing', async () => {
    const env = { DBUS_SESSION_BUS_ADDRESS: '', PATH: '', DEPLOY: 'from-env' };
    const store = await openCredentialStore(env, 'linux');
    expect(store).toBeInstanceOf(EnvironmentStore);
    await expect(store.write('x', 'y', 'utf8')).rejects.toThrow(
      /no credential store on this machine/,
    );
    const values = await readCredentials(
      store,
      [{ name: 'deploy', encoding: 'utf8', env: 'DEPLOY' }],
      env,
    );
    expect(values.get('deploy')).toEqual({ value: 'from-env', from: 'environment' });
  });

  it("checks credentials.toml's file credentials", async () => {
    const home = await folder();
    writeFileSync(path.join(home, 'credentials.toml'), '[dot-env]\nkind = "file"\n');
    await expect(readEntries(home)).rejects.toThrow(/a file credential needs its source/);
    writeFileSync(
      path.join(home, 'credentials.toml'),
      '[dot-env]\nkind = "file"\nsource = "C:/app/.env"\n',
    );
    expect((await readEntries(home)).get('dot-env')).toEqual({
      kind: 'file',
      source: 'C:/app/.env',
    });
  });
});

describe("doctor's credentials section (FR-15.12, FR-07.13)", () => {
  const messages = async (
    platform: NodeJS.Platform,
    probe = { languageMode: 'FullLanguage', policies: {} },
    env: NodeJS.ProcessEnv = {},
  ): Promise<string[]> =>
    (await checkCredentials(env, { platform, probe: () => Promise.resolve(probe) })).map(
      (finding) => `${finding.level} ${finding.message}`,
    );

  it('names the store, Constrained Language Mode, policy overrides and a missing D-Bus session', async () => {
    expect(await messages('win32')).toEqual([
      'ok credentials: kept in Windows Credential Manager',
      `note ${OWN_USER}`,
      `note ${reachDetails()}`,
    ]);
    const constrained = await messages(
      'win32',
      { languageMode: 'ConstrainedLanguage', policies: { MachinePolicy: 'AllSigned' } },
      { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    );
    expect(constrained[0]).toBe(
      `warning credentials: PowerShell runs in ConstrainedLanguage, which blocks Add-Type, so they're kept in DPAPI-protected files in ${path.join('C:\\Users\\me\\AppData\\Local', COMMAND, 'credentials')}`,
    );
    expect(constrained[1]).toMatch(
      /a group policy sets PowerShell's execution policy \(MachinePolicy AllSigned\)/,
    );
    expect((await messages('linux', undefined, { PATH: '' }))[0]).toMatch(
      /^warning credentials: libsecret can't be used \(secret-tool isn't installed\), so they're read from your environment variables$/,
    );
    expect(OWN_USER).toMatch(/^agents run as your OS user/);
  });
});
