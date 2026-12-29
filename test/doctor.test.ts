// Phase 8: `antctl doctor` (FR-15.12, FR-15.13; ADR-0028 "Where the folder may live"; P01 check 0.5).
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { hash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import {
  LOW_DISK_BYTES,
  busyRetriesSince,
  checkNode,
  runDoctor,
  type DoctorOptions,
  type Finding,
} from '../src/doctor/doctor.js';
import {
  folderLocation,
  parseDriveTypes,
  parseMacMount,
  parseSyncRoots,
  type LocationDeps,
} from '../src/doctor/location.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { setUpFolder } from '../src/home/setup.js';
import { loadMigrations } from '../src/ledger/db.js';
import { CHAIN_EVENTS, openLedger } from '../src/ledger/ledger.js';
import { loadSqlite } from '../src/ledger/sqlite.js';
import { COLONY_ENV, NO_DISK_WAIT_ENV } from '../src/name.js';
import { envWith, runNode, tempDir, withoutAgentTools } from './helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

/** This app's ledger schema version. */
const APP = loadMigrations().length;

/** An OS faked from a list of existing paths and the output of each program. */
function fakeOs(
  platform: NodeJS.Platform,
  options: {
    exists?: string[];
    files?: Record<string, string>;
    programs?: Record<string, string | Error>;
    env?: NodeJS.ProcessEnv;
    homedir?: string;
    fsType?: number;
  } = {},
): LocationDeps & { ran: string[] } {
  const ran: string[] = [];
  const exists = new Set(options.exists ?? []);
  return {
    ran,
    platform,
    env: options.env ?? {},
    homedir: options.homedir ?? (platform === 'win32' ? 'C:\\Users\\ana' : '/home/ana'),
    run: async (file) => {
      ran.push(file);
      const output = options.programs?.[file];
      if (output === undefined || output instanceof Error) throw output ?? new Error('not found');
      return output;
    },
    readFile: (file) => options.files?.[file],
    exists: (file) => exists.has(file),
    realpath: (file) => file,
    fsType: () => options.fsType ?? 0xef53,
  };
}

const REG_OUTPUT = [
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\OneDrive!S-1-5-21-1-2-3-1001!Personal!7d4',
  '    DisplayNameResource    REG_SZ    OneDrive - Personal',
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\OneDrive!S-1-5-21-1-2-3-1001!Personal!7d4\\UserSyncRoots',
  '    S-1-5-21-1-2-3-1001    REG_SZ    C:\\Users\\ana\\OneDrive',
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\Dropbox!S-1-5-21-1-2-3-1001!101\\UserSyncRoots',
  '    S-1-5-21-1-2-3-1001    REG_SZ    D:\\Dropbox',
  '',
].join('\r\n');

const DRIVES = 'C:\\|Fixed\r\nD:\\|Fixed\r\nZ:\\|Network\r\n';

describe('where your colony lives, on Windows (check 0.5)', () => {
  const win = (options: Parameters<typeof fakeOs>[1] = {}) =>
    fakeOs('win32', {
      ...options,
      programs: { 'reg.exe': REG_OUTPUT, 'powershell.exe': DRIVES, ...options.programs },
    });

  it("reads the shell's sync roots from the registry", () => {
    expect(parseSyncRoots(REG_OUTPUT)).toEqual([
      { provider: 'OneDrive', root: 'C:\\Users\\ana\\OneDrive' },
      { provider: 'Dropbox', root: 'D:\\Dropbox' },
    ]);
    expect(parseDriveTypes(DRIVES)).toEqual(
      new Map([
        ['C:', 'Fixed'],
        ['D:', 'Fixed'],
        ['Z:', 'Network'],
      ]),
    );
  });

  it('finds a folder inside OneDrive, whatever its case, and one that does not exist yet', async () => {
    const where = await folderLocation('c:\\users\\ANA\\onedrive\\x\\.fleet', win());
    expect(where.synced).toEqual({ provider: 'OneDrive', root: 'C:\\Users\\ana\\OneDrive' });
    expect(where.network).toBeUndefined();
  });

  it('finds Dropbox from the registry and from its info.json, and OneDrive from its variable', async () => {
    expect((await folderLocation('D:\\Dropbox\\f', win())).synced?.provider).toBe('Dropbox');
    const info = { personal: { path: 'E:\\Box\\Dropbox' } };
    const fromFile = win({
      env: { LOCALAPPDATA: 'C:\\Users\\ana\\AppData\\Local' },
      files: { 'C:\\Users\\ana\\AppData\\Local\\Dropbox\\info.json': JSON.stringify(info) },
      programs: { 'reg.exe': new Error('key not found') },
    });
    expect((await folderLocation('E:\\Box\\Dropbox\\f', fromFile)).synced).toEqual({
      provider: 'Dropbox (personal)',
      root: 'E:\\Box\\Dropbox',
    });
    const fromEnv = win({
      env: { OneDriveCommercial: 'C:\\Users\\ana\\OneDrive - Work' },
      programs: { 'reg.exe': new Error('key not found') },
    });
    expect((await folderLocation('C:\\Users\\ana\\OneDrive - Work\\f', fromEnv)).synced?.root).toBe(
      'C:\\Users\\ana\\OneDrive - Work',
    );
  });

  it('finds a UNC path without asking the OS, and a network drive with one PowerShell call', async () => {
    const deps = win();
    expect((await folderLocation('\\\\server\\share\\f', deps)).network).toBe('a network path');
    expect(deps.ran).not.toContain('powershell.exe');
    expect((await folderLocation('Z:\\f', deps)).network).toBe('Z: is a network drive');
    expect(deps.ran.filter((file) => file === 'powershell.exe')).toHaveLength(1);
  });

  it('passes a local folder, and says when it could not check the drive', async () => {
    const ok = await folderLocation('C:\\Users\\ana\\.fleet', win());
    expect(ok).toEqual({ checked: 'C:\\Users\\ana\\.fleet', unsure: [] });
    const unsure = await folderLocation(
      'C:\\Users\\ana\\.fleet',
      win({ programs: { 'powershell.exe': new Error('blocked') } }),
    );
    expect(unsure.unsure).toEqual(['the drive type']);
  });
});

describe('where your colony lives, on Linux and macOS (faked output)', () => {
  it('names network file systems by their statfs type on Linux', async () => {
    const nfs = fakeOs('linux', { exists: ['/', '/mnt'], fsType: 0x6969 });
    expect((await folderLocation('/mnt/nfs/f', nfs)).network).toBe('a NFS file system');
    const wsl = fakeOs('linux', { exists: ['/'], fsType: 0x01021997 });
    expect((await folderLocation('/mnt/c/f', wsl)).network).toMatch(/^a 9p /);
    const local = fakeOs('linux', { exists: ['/'], fsType: 0xef53 });
    expect(await folderLocation('/home/ana/.fleet', local)).toEqual({
      checked: '/home/ana/.fleet',
      unsure: [],
    });
  });

  it('finds the usual synced folders on Linux', async () => {
    const deps = fakeOs('linux', {
      exists: ['/', '/home/ana/OneDrive'],
      files: { '/home/ana/.dropbox/info.json': '{"business":{"path":"/data/Dropbox (Work)"}}' },
    });
    expect((await folderLocation('/home/ana/OneDrive/f', deps)).synced?.provider).toBe('OneDrive');
    expect((await folderLocation('/data/Dropbox (Work)/f', deps)).synced?.provider).toBe(
      'Dropbox (business)',
    );
  });

  it('reads mounts on macOS and knows the File Provider and iCloud folders', async () => {
    const mount = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)',
      '//ana@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by ana)',
    ].join('\n');
    expect(parseMacMount(mount, '/Volumes/share/f')).toEqual({
      mount: '/Volumes/share',
      type: 'smbfs',
    });
    const deps = fakeOs('darwin', {
      homedir: '/Users/ana',
      exists: ['/', '/Users/ana/Library/Mobile Documents/com~apple~CloudDocs/Desktop'],
      programs: { '/sbin/mount': mount },
    });
    expect((await folderLocation('/Volumes/share/f', deps)).network).toBe(
      'a smbfs mount at /Volumes/share',
    );
    expect(
      (await folderLocation('/Users/ana/Library/CloudStorage/OneDrive-Personal/f', deps)).synced
        ?.root,
    ).toBe('/Users/ana/Library/CloudStorage');
    expect((await folderLocation('/Users/ana/Documents/f', deps)).synced?.provider).toBe(
      'iCloud Desktop & Documents',
    );
    expect(await folderLocation('/Users/ana/.fleet', deps)).toEqual({
      checked: '/Users/ana/.fleet',
      unsure: [],
    });
  });
});

describe('the runtime check', () => {
  it('reports a too-old Node, a working one, and the recommended one', () => {
    expect(checkNode('v22.16.0')).toMatchObject({ level: 'problem' });
    expect(checkNode('22.16.0').fix).toMatch(/install Node 26/);
    // A newer-than-tested Node can't be acted on: a note, shown with --verbose (P30 point 4).
    expect(checkNode('24.0.0')).toMatchObject({
      level: 'note',
      message: 'Node 24.0.0 works, but Node 26 is recommended',
    });
    expect(checkNode('26.14.0')).toEqual({ check: 'node', level: 'ok', message: 'Node 26.14.0' });
  });
});

/** Doctor with the OS faked: a local disk with plenty of space, unless told otherwise. */
function doctor(home: string, options: Partial<DoctorOptions> = {}): Promise<Finding[]> {
  return runDoctor({
    home,
    env: {},
    homedir: os.homedir(),
    nodeVersion: '26.14.0',
    location: fakeOs(process.platform === 'win32' ? 'win32' : 'linux', {
      exists: [path.parse(home).root],
      programs: { 'reg.exe': '', 'powershell.exe': '' },
    }),
    freeBytes: () => 100 * LOW_DISK_BYTES,
    ...options,
  });
}

const levels = (findings: Finding[]) => findings.map((f) => `${f.check} ${f.level}`);

async function initialized(): Promise<string> {
  const home = path.join(tempDir(), 'fleet');
  await setUpFolder(home, resolveCaller({}));
  return home;
}

/** Every file under `dir` with its hash and modified time. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const abs = path.join(entry.parentPath, entry.name);
    const key = path.relative(dir, abs);
    out[key] = entry.isFile()
      ? `${hash('sha256', readFileSync(abs), 'hex')} ${statSync(abs).mtimeMs}`
      : 'folder';
  }
  return out;
}

describe('doctor on your colony and the ledger', () => {
  it('passes a freshly set-up folder', async () => {
    const findings = await doctor(await initialized());
    expect(levels(findings)).toEqual([
      'node ok',
      'version ok',
      'folder ok',
      'location ok',
      'ledger ok',
      'busy ok',
      'logs ok',
      'brief ok',
      'disk ok',
    ]);
    expect(findings[4]?.message).toMatch(
      new RegExp(`^ledger schema ${APP}, 4 rows, checksum chain verified in full`),
    );
  });

  it('reports a missing folder, except for init', async () => {
    const home = path.join(tempDir(), 'nothing');
    const findings = await doctor(home);
    // Not a problem: other commands and doctor set a default folder up first (P30 point 4).
    expect(findings.find((f) => f.check === 'folder')).toMatchObject({
      level: 'info',
      message: `not set up yet: no colony at ${home}`,
    });
    expect(levels(await doctor(home, { forInit: true }))).toEqual([
      'node ok',
      'version ok',
      'folder ok',
      'location ok',
      'ledger ok',
      'disk ok',
    ]);
  });

  it('reports a folder inside OneDrive, and init must not use it', async () => {
    const home = path.join(tempDir(), 'fleet');
    const findings = await doctor(home, {
      location: fakeOs('win32', {
        env: { OneDrive: path.dirname(home) },
        programs: { 'reg.exe': '', 'powershell.exe': '' },
      }),
    });
    const synced = findings.find((f) => f.check === 'location');
    expect(synced).toMatchObject({ level: 'problem', blocksInit: true });
    expect(synced?.message).toBe(
      `your colony is inside a folder OneDrive syncs (${path.dirname(home)}): sync tools can corrupt the ledger`,
    );
    expect(synced?.fix).toContain(COLONY_ENV);
  });

  it('changes nothing: no checkpoint row, no snapshot, no file, no migration (FR-15.13)', async () => {
    const home = await initialized();
    const before = fingerprint(home);
    const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    const rows = (await ledger.history()).length;
    const meta = await ledger.meta();
    await ledger.close();
    const files = (dir: string) => Object.keys(fingerprint(dir)).filter((f) => !/\.db/.test(f));
    const beforeFiles = files(home);
    await doctor(home);
    await doctor(home);
    const after = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    expect((await after.history()).length).toBe(rows);
    expect((await after.history()).map((r) => r.type)).not.toContain(CHAIN_EVENTS.checkpoint);
    expect(await after.meta()).toEqual(meta);
    await after.close();
    expect(files(home)).toEqual(beforeFiles);
    for (const [file, print] of Object.entries(before)) {
      if (!/\.db/.test(file)) expect(fingerprint(home)[file]).toBe(print);
    }
  });

  it('reports a broken chain by its row, with how to re-anchor', async () => {
    const home = await initialized();
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(ledgerFile(home));
    db.prepare(`UPDATE history SET body = '{"n":1}' WHERE seq = 2`).run();
    db.close();
    const finding = (await doctor(home)).find((f) => f.check === 'ledger');
    expect(finding?.level).toBe('problem');
    expect(finding?.message).toMatch(/checksum chain is broken: row #2 .* was changed/);
    expect(finding?.fix).toMatch(/ledger reanchor --reason/);
  });

  it('checks the whole chain, not only after the last checkpoint', async () => {
    const home = await initialized();
    const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    await ledger.verify(); // writes a checkpoint after row 3
    await ledger.close();
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(ledgerFile(home));
    db.prepare(`UPDATE history SET body = '{"n":1}' WHERE seq = 1`).run();
    db.close();
    const finding = (await doctor(home)).find((f) => f.check === 'ledger');
    expect(finding?.message).toMatch(/row #1 .* was changed/);
  });

  it('reports an older schema without migrating it, and refuses a newer one', async () => {
    const home = await initialized();
    const file = ledgerFile(home);
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(file);
    db.exec(`UPDATE meta SET value = '1' WHERE key = 'schema_version'`);
    db.close();
    const findings = await doctor(home);
    expect(findings.find((f) => f.check === 'ledger')).toMatchObject({
      level: 'warning',
      message: `the ledger's schema is version 1, this app's is ${APP}`,
    });
    const again = new DatabaseSync(file);
    expect(again.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get()?.value).toBe(
      '1',
    );
    again.exec(`UPDATE meta SET value = '${APP + 1}' WHERE key = 'schema_version'`);
    again.close();
    const newer = (await doctor(home)).find((f) => f.check === 'ledger');
    expect(newer?.level).toBe('problem');
    expect(newer?.message).toMatch(`schema version ${APP + 1}, newer than this app's ${APP}`);
  });

  it('reports busy retries in the last 7 days from the ledger log', async () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    const log = [
      '2026-11-01T10:00:00.000Z pid 5 busy retry 1: append goal.created',
      '2026-12-08T10:00:00.000Z pid 6 busy retry 1: append goal.created',
      '2026-12-08T10:00:01.000Z pid 6 slow transaction: migrate took 1.2 s',
      '2026-12-09T11:00:00.000Z pid 7 busy retry 2: append goal.created',
    ].join('\n');
    expect(busyRetriesSince(log, now - 7 * 86_400_000)).toBe(2);
    const home = await initialized();
    writeFileSync(path.join(home, 'ledger', 'logs', 'ledger.log'), `${log}\n`);
    const finding = (await doctor(home, { now })).find((f) => f.check === 'busy');
    expect(finding).toMatchObject({ level: 'warning' });
    expect(finding?.message).toMatch(/^2 busy retries on the ledger in the last 7 days/);
  });

  it('warns about low disk space and an unwritable or wrong folder', async () => {
    const home = await initialized();
    const low = await doctor(home, { freeBytes: () => 200 * 1024 ** 2 });
    expect(low.find((f) => f.check === 'disk')).toMatchObject({
      level: 'warning',
      message: 'only 200 MB free on the disk of your colony',
    });
    const file = path.join(tempDir(), 'a-file');
    writeFileSync(file, '');
    expect((await doctor(file, { forInit: true })).find((f) => f.check === 'folder')).toMatchObject(
      {
        level: 'problem',
        blocksInit: true,
      },
    );
    const bare = tempDir();
    mkdirSync(path.join(bare, 'x'));
    expect((await doctor(bare)).find((f) => f.check === 'folder')?.message).toMatch(/isn't set up/);
  });
});

describe('antctl doctor', () => {
  it('prints one line per finding and exits 1 on a problem', async () => {
    let stdout = '';
    let stderr = '';
    const io = {
      stdout: (text: string) => void (stdout += text),
      stderr: (text: string) => void (stderr += text),
      env: {},
      cwd: tempDir(),
      homedir: tempDir(),
    };
    // A folder that isn't there isn't a problem (P30 point 4); a file in its place is one.
    const home = path.join(tempDir(), 'none');
    writeFileSync(home, 'not a folder');
    const code = await main(['doctor', '--colony', home], io);
    expect(code).toBe(EXIT.failed);
    expect(stdout, stderr).toContain(`problem  ${home} is a file, not a folder; `);
    // Only what needs attention is listed, then how many checks there are (FR-15.09).
    expect(stdout).not.toMatch(/^(ok|note) /m);
    const counted =
      /^(\d+) checks, the rest are fine \(`antctl doctor --verbose` shows every one\)$/m;
    const total = Number(counted.exec(stdout)?.[1]);
    expect(stderr, stdout).toBe(
      'error: doctor found 1 problem(s); fix each as its line says, then run doctor again\n',
    );
    stdout = '';
    await main(['doctor', '--json', '--colony', home], io);
    const findings = JSON.parse(stdout) as Finding[];
    expect(total).toBe(findings.length);
    expect(findings.map((f) => f.check)).toEqual([
      'node',
      'version',
      'folder',
      'location',
      'disk',
      'runtime',
      // Whether the daemon can keep live terminals here (P12 phase 1).
      'terminals',
      // Which credentials store, and that agents run as your user (P08 phase 3).
      'credentials',
      'credentials',
      // What agents can reach (P19 point 8).
      'credentials',
      // The pinned browser (missing or not), then that agents share your OS user (P08 phase 11).
      ...findings.filter((f) => f.check === 'browser').map(() => 'browser'),
      // git for worktrees (P08 phase 5): not on this test's empty PATH.
      'git',
      'agent-tool',
      'agent-tool',
      'agent-tool',
      'agent-tool',
      'agent-tool',
      // Whether each agent tool's own history can be read for a folder's first sync (ADR-0034).
      'tool-history',
      'tool-history',
      'tool-history',
      'tool-history',
      // The app's examples that load (P11 phase 8).
      'examples',
    ]);
  });

  it.runIf(process.platform !== 'darwin')(
    'reports a folder inside OneDrive, from the real entry (P01 phase 8)',
    () => {
      const root = tempDir();
      const sync = path.join(root, 'OneDrive');
      mkdirSync(sync);
      // Windows: the OneDrive client's variable; Linux: ~/OneDrive.
      const env = withoutAgentTools(
        process.platform === 'win32' ? envWith({ OneDrive: sync }) : envWith({ HOME: root }),
      );
      const result = runNode(['doctor', '--colony', path.join(sync, 'fleet')], { env });
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(
        `problem  your colony is inside a folder OneDrive syncs (${sync})`,
      );
    },
  );
});
