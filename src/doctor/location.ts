// Is your colony on a network drive or inside a synced folder? WAL doesn't work across network file
// systems and sync tools can corrupt the ledger, so doctor reports both (ADR-0028 "Where the folder
// may live", FR-15.12; P01 check 0.5). Each OS has its own way; tests fake each one's output.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import path from 'node:path';
import { systemProgram } from '../proc/system-program.js';

/** How long one OS query may take before it counts as failed. */
const QUERY_TIMEOUT_MS = 15_000;

/** What the checks ask the OS; tests replace it to fake each OS. */
export interface LocationDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** Runs a program without a shell and returns its stdout. */
  run: (file: string, args: string[]) => Promise<string>;
  /** A file's text, or undefined when it can't be read. */
  readFile: (file: string) => string | undefined;
  exists: (file: string) => boolean;
  /** The path with links resolved (`realpathSync.native`). */
  realpath: (file: string) => string;
  /** `statfs`'s file system type number (Linux). */
  fsType: (dir: string) => number;
}

function runProgram(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      systemProgram(file),
      args,
      { encoding: 'utf8', windowsHide: true, timeout: QUERY_TIMEOUT_MS, maxBuffer: 8 << 20 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

export function realLocationDeps(env: NodeJS.ProcessEnv, homedir: string): LocationDeps {
  return {
    platform: process.platform,
    env,
    homedir,
    run: runProgram,
    readFile: (file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    },
    exists: existsSync,
    realpath: (file) => realpathSync.native(file),
    fsType: (dir) => statfsSync(dir).type,
  };
}

export interface Location {
  /** The path checked: the folder, or the nearest part of its path that exists. */
  checked: string;
  /** Why it counts as a network drive, if it does. */
  network?: string;
  /** The synced folder it's inside, if any: provider and root. */
  synced?: { provider: string; root: string };
  /** Queries that failed, so the answer may be incomplete. */
  unsure: string[];
}

/** True when `child` is `parent` or inside it, by the rules of the path module given. */
export function isInside(child: string, parent: string, paths: path.PlatformPath = path): boolean {
  const relative = paths.relative(paths.resolve(parent), paths.resolve(child));
  return relative === '' || (relative.split(paths.sep)[0] !== '..' && !paths.isAbsolute(relative));
}

/** The real path of the part of `dir` that exists, with the rest added back. */
function existingRealPath(dir: string, deps: LocationDeps, paths: path.PlatformPath): string {
  let existing = paths.resolve(dir);
  const rest: string[] = [];
  while (!deps.exists(existing)) {
    const parent = paths.dirname(existing);
    if (parent === existing) break;
    rest.unshift(paths.basename(existing));
    existing = parent;
  }
  try {
    return paths.join(deps.realpath(existing), ...rest);
  } catch {
    return paths.join(existing, ...rest);
  }
}

interface SyncRoot {
  provider: string;
  root: string;
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Dropbox's `info.json`: `{ "personal": { "path": ... }, "business": { ... } }`. */
function dropboxRoots(text: string | undefined): SyncRoot[] {
  const json = parseJson(text);
  if (typeof json !== 'object' || json === null) return [];
  return Object.entries(json).flatMap(([account, info]) => {
    const root = (info as { path?: unknown } | null)?.path;
    return typeof root === 'string' ? [{ provider: `Dropbox (${account})`, root }] : [];
  });
}

/** Windows' sync-root registry key: every Cloud Files provider (OneDrive, iCloud, Dropbox, Box). */
export const SYNC_ROOT_KEY =
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager';

/**
 * Parses `reg query <SYNC_ROOT_KEY> /s`: values under `...\<Provider>!<SID>!...\UserSyncRoots` are
 * `<SID>  REG_SZ  <path>`.
 */
export function parseSyncRoots(stdout: string): SyncRoot[] {
  const roots: SyncRoot[] = [];
  let key = '';
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('HKEY_')) key = line.trim();
    const value = /^\s+(S-1-[\d-]+)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/.exec(line);
    if (value && /\\UserSyncRoots$/i.test(key)) {
      const provider = (key.split('\\').at(-2) ?? '').split('!')[0] || 'a sync tool';
      roots.push({ provider, root: value[2]!.trim() });
    }
  }
  return roots;
}

/** Parses `powershell ... DriveInfo` output: one `C:|Fixed` line per drive. */
export function parseDriveTypes(stdout: string): Map<string, string> {
  const drives = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const [name, type] = line.trim().split('|');
    if (name && type && /^[a-z]:/i.test(name)) drives.set(name.slice(0, 2).toUpperCase(), type);
  }
  return drives;
}

const DRIVE_TYPES_SCRIPT =
  "[System.IO.DriveInfo]::GetDrives() | ForEach-Object { '{0}|{1}' -f $_.Name, $_.DriveType }";

async function windowsLocation(dir: string, deps: LocationDeps): Promise<Location> {
  const paths = path.win32;
  const real = existingRealPath(dir, deps, paths);
  const result: Location = { checked: real, unsure: [] };

  // A UNC path (\\server\share) is a network path; \\?\ and \\.\ are local device paths.
  for (const candidate of [paths.resolve(dir), real]) {
    if (/^\\\\(?![?.]\\)/.test(candidate) || /^\\\\\?\\UNC\\/i.test(candidate)) {
      result.network = 'a network path';
    }
  }
  const letter = /^[a-z]:/i.exec(real)?.[0]?.toUpperCase();
  if (!result.network && letter) {
    try {
      const drives = parseDriveTypes(
        await deps.run('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          DRIVE_TYPES_SCRIPT,
        ]),
      );
      if (drives.get(letter) === 'Network') result.network = `${letter} is a network drive`;
    } catch {
      result.unsure.push('the drive type');
    }
  }

  const roots: SyncRoot[] = [];
  try {
    roots.push(...parseSyncRoots(await deps.run('reg.exe', ['query', SYNC_ROOT_KEY, '/s'])));
  } catch {
    // The key is missing when no sync tool ever registered; the other signals still apply.
  }
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const root = deps.env[name];
    if (root) roots.push({ provider: 'OneDrive', root });
  }
  for (const base of [deps.env.LOCALAPPDATA, deps.env.APPDATA]) {
    if (base) roots.push(...dropboxRoots(deps.readFile(paths.join(base, 'Dropbox', 'info.json'))));
  }
  for (const name of ['iCloudDrive', 'iCloud Drive']) {
    const root = paths.join(deps.homedir, name);
    if (deps.exists(root)) roots.push({ provider: 'iCloud', root });
  }
  // path.win32 compares without case, as Windows does.
  const synced = roots.find((root) => isInside(real, root.root, paths));
  if (synced) result.synced = synced;
  return result;
}

/** File systems that put the folder on another machine, by `statfs` type number (Linux). */
export const LINUX_REMOTE_FS: ReadonlyMap<number, string> = new Map([
  [0x6969, 'NFS'],
  [0x517b, 'SMB'],
  [0xff534d42, 'CIFS'],
  [0xfe534d42, 'SMB2'],
  [0x65735546, 'FUSE (e.g. sshfs, rclone)'],
  [0x01021997, '9p (e.g. WSL /mnt/c, VM shares)'],
  [0x00c36400, 'Ceph'],
  [0x5346414f, 'AFS'],
  [0x0bd00bd0, 'Lustre'],
  [0x47504653, 'GPFS'],
]);

async function linuxLocation(dir: string, deps: LocationDeps): Promise<Location> {
  const paths = path.posix;
  const real = existingRealPath(dir, deps, paths);
  const result: Location = { checked: real, unsure: [] };
  let existing = real;
  while (!deps.exists(existing) && paths.dirname(existing) !== existing) {
    existing = paths.dirname(existing);
  }
  try {
    const type = deps.fsType(existing) >>> 0;
    const name = LINUX_REMOTE_FS.get(type);
    if (name) result.network = `a ${name} file system`;
  } catch {
    result.unsure.push('the file system type');
  }
  // Linux sync clients have no common registry: Dropbox's info.json, and the usual folders.
  const roots = dropboxRoots(deps.readFile(paths.join(deps.homedir, '.dropbox', 'info.json')));
  for (const [provider, name] of [
    ['OneDrive', 'OneDrive'],
    ['Nextcloud', 'Nextcloud'],
    ['pCloud', 'pCloudDrive'],
  ] as const) {
    const root = paths.join(deps.homedir, name);
    if (deps.exists(root)) roots.push({ provider, root });
  }
  const synced = roots.find((root) => isInside(real, root.root, paths));
  if (synced) result.synced = synced;
  return result;
}

/** Network file systems as `mount` names them on macOS. */
const MAC_REMOTE_FS = new Set(['smbfs', 'nfs', 'afpfs', 'webdav', 'macfuse', 'osxfuse']);

/** The mount `dir` is on, from `/sbin/mount` output: `//u@srv/share on /Volumes/share (smbfs, ...)`. */
export function parseMacMount(
  stdout: string,
  dir: string,
): { mount: string; type: string } | undefined {
  let best: { mount: string; type: string } | undefined;
  for (const line of stdout.split('\n')) {
    const match = /^.* on (.+) \(([^,)]+)/.exec(line);
    if (!match) continue;
    const mount = match[1]!;
    if (isInside(dir, mount, path.posix) && (!best || mount.length > best.mount.length)) {
      best = { mount, type: match[2]!.trim() };
    }
  }
  return best;
}

async function macLocation(dir: string, deps: LocationDeps): Promise<Location> {
  const paths = path.posix;
  const real = existingRealPath(dir, deps, paths);
  const result: Location = { checked: real, unsure: [] };
  try {
    const mount = parseMacMount(await deps.run('/sbin/mount', []), real);
    if (mount && MAC_REMOTE_FS.has(mount.type)) {
      result.network = `a ${mount.type} mount at ${mount.mount}`;
    }
  } catch {
    result.unsure.push('the mounts');
  }
  const home = deps.homedir;
  const roots: SyncRoot[] = [
    // OneDrive, Dropbox, Google Drive, Box and others through the File Provider.
    { provider: 'a cloud storage app', root: paths.join(home, 'Library', 'CloudStorage') },
    { provider: 'iCloud Drive', root: paths.join(home, 'Library', 'Mobile Documents') },
    ...dropboxRoots(deps.readFile(paths.join(home, '.dropbox', 'info.json'))),
  ];
  // iCloud "Desktop & Documents" syncs those two folders when it's on.
  const cloudDocs = paths.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  if (deps.exists(paths.join(cloudDocs, 'Desktop'))) {
    roots.push({ provider: 'iCloud Desktop & Documents', root: paths.join(home, 'Desktop') });
    roots.push({ provider: 'iCloud Desktop & Documents', root: paths.join(home, 'Documents') });
  }
  const synced = roots.find((root) => isInside(real, root.root, paths));
  if (synced) result.synced = synced;
  return result;
}

/** Where `dir` lives: on a network drive, inside a synced folder, or neither (ADR-0028). */
export function folderLocation(dir: string, deps: LocationDeps): Promise<Location> {
  switch (deps.platform) {
    case 'win32':
      return windowsLocation(dir, deps);
    case 'darwin':
      return macLocation(dir, deps);
    default:
      return linuxLocation(dir, deps);
  }
}
