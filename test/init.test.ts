// Phase 8: `antctl init` (FR-15.02–FR-15.05, FR-15.14–FR-15.18; ADR-0004, ADR-0006, ADR-0029).
import { hash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { appVersion } from '../src/app.js';
import { resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';

import { EXIT } from '../src/errors.js';
import { parseToml } from '../src/files/toml.js';
import { ledgerFile } from '../src/home/home.js';
import {
  DEFAULTS_DIR,
  DEFAULT_FILES,
  LAYOUT_FOLDERS,
  fillPlaceholders,
} from '../src/home/layout.js';
import { setUpFolder } from '../src/home/setup.js';
import {
  APP_EVENTS,
  DEFAULT_BUSY_TIMEOUT_MS,
  FILE_CHANGED,
  KEEP_SNAPSHOTS,
  openLedger,
} from '../src/ledger/ledger.js';
import {
  COLONIES_FILE,
  COLONIES_FOLDER,
  COLONY_ENV,
  COMMAND,
  DEFAULT_COLONY,
  NEST_FOLDER,
  PRODUCT_NAME,
  SETTINGS_FILE,
} from '../src/name.js';
import { DEFAULT_SETTINGS, parseSettingsText } from '../src/settings/settings.js';
import { REPO_DIR, envWith, runNode, tempDir, withoutAgentTools } from './helpers.js';

/** FR-15.03's layout as `init` leaves it: files, and folders with a trailing slash. */
const LAYOUT = [
  'abilities/',
  'adapters/',
  'brief.md',
  'browser/',
  'checks/',
  'commands/',
  `${SETTINGS_FILE}`,
  'fleets/',
  'flows/',
  'front-doors/',
  'hooks/',
  'lanes.toml',
  'ledger/',
  'ledger/backups/',
  'ledger/digests/',
  `ledger/${COMMAND}.db`,
  'ledger/logs/',
  'mods-state/',
  'output-types/',
  'outputs/',
  'persons/',
  'processes/',
  'runs/',
  'team/',
  'team/knowledge/',
  'team/projects/',
  'triggers/',
  'work/',
].sort();

/** Everything in `dir`, leaving out the ledger's own working files (WAL, snapshots). */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const rel = path.relative(dir, path.join(entry.parentPath, entry.name)).replace(/\\/g, '/');
      return entry.isDirectory() ? `${rel}/` : rel;
    })
    .filter((rel) => !/^ledger\/backups\/.|\.db-(wal|shm)$/.test(rel))
    .sort();
}

/** Every file outside `ledger/` with its hash and modified time. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of tree(dir)) {
    if (rel.startsWith('ledger/')) continue;
    const abs = path.join(dir, rel);
    out[rel] = rel.endsWith('/')
      ? 'folder'
      : `${hash('sha256', readFileSync(abs), 'hex')} ${statSync(abs).mtimeMs}`;
  }
  return out;
}

async function init(home: string, env: NodeJS.ProcessEnv = {}) {
  let stdout = '';
  let stderr = '';
  const code = await main(['init', '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env,
    cwd: tempDir(),
    homedir: tempDir(),
  });
  return { code, stdout, stderr };
}

async function rows(home: string) {
  const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
  try {
    const all = await ledger.history({ limit: 1000 });
    // The app it was set up with is its own row (P11 point 0.18); the rest are what init did.
    return {
      history: all.filter((row) => row.type !== APP_EVENTS.version),
      app: all.filter((row) => row.type === APP_EVENTS.version),
      meta: await ledger.meta(),
    };
  } finally {
    await ledger.close();
  }
}

describe('init on a clean machine', () => {
  it("creates exactly FR-15.03's layout, with no persons, processes or goals", async () => {
    const home = path.join(tempDir(), 'fleet');
    const result = await init(home);
    expect(result.code).toBe(EXIT.ok);
    expect(tree(home)).toEqual(LAYOUT);
    expect(readdirSync(path.join(home, 'persons'))).toEqual([]);
    expect(readdirSync(path.join(home, 'processes'))).toEqual([]);
    expect(existsSync(path.join(home, 'credentials.toml'))).toBe(false);
    const { history, app, meta } = await rows(home);
    expect(history.every((row) => row.type === FILE_CHANGED)).toBe(true);
    expect(app.map((row) => [row.actor, (row.body as { version: string }).version])).toEqual([
      ['core', appVersion()],
    ]);
    expect(meta.owner).toBe(userInfo().username);
    expect(meta.machine_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.hostname).toBeTruthy();
  });

  it('records every file it created as its first change, made by whoever ran it', async () => {
    const home = path.join(tempDir(), 'fleet');
    await init(home);
    const { history } = await rows(home);
    expect(history.map((row) => [row.actor, (row.body as { path: string }).path])).toEqual(
      DEFAULT_FILES.map((file) => ['local', file.path]),
    );
    expect(history.map((row) => (row.body as { change: string }).change)).toEqual([
      'created',
      'created',
      'created',
    ]);
  });

  it('says what it made, and with no agent tool ready stops after step 2 saying how to fix it (FR-15.17)', async () => {
    const home = path.join(tempDir(), 'fleet');
    const { stdout, stderr } = await init(home);
    expect(stderr).toBe('');
    // Short progress lines, and no warning of doctor's (FR-15.26, R05 M3): `antctl doctor` has
    // them all.
    expect(stdout.split('\n').slice(0, 3)).toEqual([
      expect.stringMatching(/^checking this machine… (ok|\d+ problem\(s\))$/),
      'checking your agent tools… none ready',
      `setting up ${home}… done (0 models)`,
    ]);
    expect(stdout).not.toMatch(/^ *(ok|warning) /m);
    expect(stdout).not.toContain('created the ledger');
    expect(stdout).toContain(`set ${COLONY_ENV}=${home}`);
    expect(stdout.trimEnd().split('\n').slice(-6)).toEqual([
      'no agent tool is ready, so init stops here; to get one ready:',
      expect.stringMatching(/^ {2}Antigravity CLI: install /),
      expect.stringMatching(/^ {2}Claude Code: install Claude Code with `npm install -g /),
      expect.stringMatching(/^ {2}Codex: install /),
      expect.stringMatching(/^ {2}OpenCode: install /),
      `then run \`${COMMAND} init\` again to add its models`,
    ]);
  });

  it('creates the nest and its main colony when no colony is named (FR-15.02, FR-15.23)', async () => {
    const homedir = tempDir();
    const code = await main(['init'], {
      stdout: () => undefined,
      stderr: () => undefined,
      env: {},
      cwd: tempDir(),
      homedir,
    });
    expect(code).toBe(EXIT.ok);
    expect(readdirSync(homedir)).toEqual([NEST_FOLDER]);
    const nest = path.join(homedir, NEST_FOLDER);
    // Elsewhere than on Windows a file says that the nest was closed to other users.
    const seen = readdirSync(nest).filter((name) => name !== '.closed-to-others');
    expect(seen.sort()).toEqual([COLONIES_FOLDER, COLONIES_FILE]);
    expect(readdirSync(path.join(nest, COLONIES_FOLDER))).toEqual([DEFAULT_COLONY]);
    expect(tree(path.join(nest, COLONIES_FOLDER, DEFAULT_COLONY))).toEqual(LAYOUT);
  });
});

describe('running init again (FR-15.18)', () => {
  it('changes nothing', async () => {
    const home = path.join(tempDir(), 'fleet');
    await init(home);
    const before = fingerprint(home);
    const rowsBefore = (await rows(home)).history.length;
    const again = await init(home);
    expect(again.code).toBe(EXIT.ok);
    expect(again.stdout).toContain(`nothing to add: ${home} has everything\n`);
    expect(fingerprint(home)).toEqual(before);
    expect((await rows(home)).history.length).toBe(rowsBefore);
  });

  it('brings back only a deleted settings file, and keeps your edits', async () => {
    const home = path.join(tempDir(), 'fleet');
    await init(home);
    writeFileSync(path.join(home, SETTINGS_FILE), '# mine\nruntime = "native"\n');
    rmSync(path.join(home, 'lanes.toml'));
    rmSync(path.join(home, 'hooks'), { recursive: true });
    const before = fingerprint(home);
    const result = await init(home);
    expect(result.stdout).toContain('created folders: hooks\n');
    expect(result.stdout).toContain('created files: lanes.toml\n');
    expect(result.stdout).toContain(
      'recorded 2 change(s) made to your folder since it was last seen',
    );
    const after = fingerprint(home);
    expect(
      Object.keys(after)
        .filter((rel) => before[rel] !== after[rel])
        .sort(),
    ).toEqual(['hooks/', 'lanes.toml']);
    expect(readFileSync(path.join(home, SETTINGS_FILE), 'utf8')).toBe(
      '# mine\nruntime = "native"\n',
    );
    const changes = (await rows(home)).history
      .slice(3)
      .map((row) => [row.actor, (row.body as { path: string; change: string }).change]);
    // Your edit and the deletion were made outside; the file init brought back is its own change.
    expect(changes).toEqual([
      ['outside', 'changed'],
      ['outside', 'deleted'],
      ['local', 'created'],
    ]);
  });

  it('recreates a deleted ledger without touching your files', async () => {
    const home = path.join(tempDir(), 'fleet');
    await init(home);
    const before = fingerprint(home);
    rmSync(path.join(home, 'ledger'), { recursive: true });
    const result = await init(home);
    expect(result.stdout).toContain('created the ledger');
    expect(fingerprint(home)).toEqual(before);
    // The files were already there, so the new ledger records them as found, not as made by init.
    expect((await rows(home)).history.map((row) => row.actor)).toEqual([
      'outside',
      'outside',
      'outside',
    ]);
  });
});

describe('where init refuses to set up', () => {
  it.runIf(process.platform !== 'darwin')('refuses a folder inside OneDrive', () => {
    const root = tempDir();
    const sync = path.join(root, 'OneDrive');
    mkdirSync(sync);
    const env = withoutAgentTools(
      process.platform === 'win32' ? envWith({ OneDrive: sync }) : envWith({ HOME: root }),
    );
    const home = path.join(sync, 'fleet');
    const result = runNode(['init', '--colony', home], { env });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(
      /^error: won't set up .*: see the problem above; pick a colony in a local/,
    );
    expect(existsSync(home)).toBe(false);
  });

  it('never writes into the installed app (FR-15.01)', async () => {
    const home = path.join(REPO_DIR, 'init-test-home');
    const result = await init(home);
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toMatch(/inside the installed app/);
    expect(existsSync(home)).toBe(false);
  });

  it('refuses while another process records file history', async () => {
    const home = path.join(tempDir(), 'fleet');
    await setUpFolder(home, resolveCaller({}));
    const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    await ledger.takeLease('file-history');
    rmSync(path.join(home, 'brief.md'));
    const result = await init(home);
    await ledger.close();
    expect(result.code).toBe(EXIT.failed);
    expect(result.stderr).toMatch(/another process is recording file history/);
    expect(existsSync(path.join(home, 'brief.md'))).toBe(false);
  });
});

describe('the default files (FR-15.04, FR-15.05)', () => {
  const settings = readFileSync(path.join(DEFAULTS_DIR, 'settings.toml'), 'utf8');

  it(`ship with the package, in ${path.basename(DEFAULTS_DIR)}/`, () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as {
      files: string[];
    };
    expect(pkg.files).toContain(path.basename(DEFAULTS_DIR));
    for (const file of DEFAULT_FILES)
      expect(existsSync(path.join(DEFAULTS_DIR, file.source))).toBe(true);
  });

  it('say the name only through placeholders, so a rename stays in src/name.ts', () => {
    for (const file of DEFAULT_FILES) {
      const text = readFileSync(path.join(DEFAULTS_DIR, file.source), 'utf8');
      expect(text).not.toMatch(/antctl|ant_/i);
    }
  });

  it('hold every global default of FR-15.04, each key with a comment', () => {
    const parsed = parseToml(settings, 'settings.toml') as Record<string, Record<string, unknown>>;
    expect(parsed).toMatchObject({
      runtime: 'auto',
      daemon: {
        cycle_seconds: 15,
        quiet_minutes: 10,
        quiet_stop_times: 3,
        wake_window_seconds: 60,
      },
      runs: { tool_start_rate: 10, report_redos: 1 },
      messages: { delivery_attempts: 3 },
      polling: { repos_seconds: 120, pull_requests_seconds: 120 },
      modifications: { rollback_after: 3, call_timeout_seconds: 10 },
      logs: { full_log_days: 30 },
      ledger: { busy_timeout_seconds: 15, snapshots: 14 },
    });
    expect(parsed.runs?.base_environment).toEqual(expect.arrayContaining(['PATH', 'PATHEXT']));
    expect('disk_budget_gb' in parsed).toBe(false);
    const lines = settings.split('\n');
    lines.forEach((line, index) => {
      if (/^[a-z_]+ *=/.test(line)) expect(lines[index - 1]).toMatch(/^# /);
    });
  });

  it("match the code's own defaults, so a missing key acts like the shipped one", () => {
    const parsed = parseToml(fillPlaceholders(settings), 'settings.toml');
    expect(parseSettingsText(parsed)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.ledger.busyTimeoutMs).toBe(DEFAULT_BUSY_TIMEOUT_MS);
    expect(DEFAULT_SETTINGS.ledger.snapshots).toBe(KEEP_SNAPSHOTS);
  });

  it('are valid as written: TOML parses, the name is filled in, the brief has its parts', async () => {
    const home = path.join(tempDir(), 'fleet');
    await setUpFolder(home, resolveCaller({}));
    for (const file of ['lanes.toml', SETTINGS_FILE]) {
      const text = readFileSync(path.join(home, file), 'utf8');
      expect(text).not.toMatch(/\{\{/);
      expect(() => parseToml(text, file)).not.toThrow();
    }
    expect(parseToml(readFileSync(path.join(home, 'lanes.toml'), 'utf8'), 'lanes.toml')).toEqual(
      {},
    );
    expect(readFileSync(path.join(home, SETTINGS_FILE), 'utf8')).toContain(PRODUCT_NAME);
    const brief = readFileSync(path.join(home, 'brief.md'), 'utf8');
    expect([...brief.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual([
      'Why',
      'Task',
      'Done when',
      'Inputs',
      'Limits',
      'Outputs',
    ]);
  });

  it('lists the layout once', () => {
    expect(new Set(LAYOUT_FOLDERS).size).toBe(LAYOUT_FOLDERS.length);
  });
});
