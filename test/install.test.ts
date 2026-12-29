// Phase 9: install (FR-15.07, NFR-10, NFR-11; ADR-0003). The package is packed with `npm pack` and
// installed globally into a throwaway prefix, never your real global install, then `init` and
// `doctor` run from it against a throwaway folder. P11 phase 13 (FR-15.07, FR-15.08, NFR-13; P11
// point 0.19): the examples, the license and its notice are in the package; `--version` and
// `analyze --help` work installed and through `npm exec`, and `analyze` finds its example in the
// installed app; nothing installs an agent tool.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { hash } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMAND, PACKAGE_NAME, SETTINGS_FILE } from '../src/name.js';
import { REPO_DIR, tempDir, withoutAgentTools } from './helpers.js';

/** npm's own CLI script next to the Node running the tests (Windows zip, or Linux and macOS). */
function npmCli(): string {
  const dir = path.dirname(process.execPath);
  const candidates = [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const found = candidates.find((file) => existsSync(file));
  if (!found) throw new Error(`npm not found next to ${process.execPath}`);
  return found;
}

function npm(args: string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [npmCli(), ...args], {
    encoding: 'utf8',
    env,
    cwd: REPO_DIR,
  });
}

/** The version in package.json. */
function pkgVersion(): string {
  const pkg = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

/** Every file in `dir` with its hash and modified time. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, abs)] =
      `${hash('sha256', readFileSync(abs), 'hex')} ${statSync(abs).mtimeMs}`;
  }
  return out;
}

describe('the packed package (P01 phase 9)', () => {
  it('installs globally from its tarball with nothing compiled, and init and doctor run from it', () => {
    // npm under a full test run on Windows can take more than two minutes; the limit is wide.
    const work = tempDir();
    const prefix = path.join(work, 'prefix');
    const home = path.join(work, 'home');
    // Keep npm away from your own settings and global folder.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      npm_config_prefix: prefix,
      npm_config_userconfig: path.join(work, 'npmrc'),
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
    };

    // A private package packs fine; only publishing refuses it. Scripts are skipped: the suite
    // has already built dist/.
    const pack = npm(['pack', '--json', '--ignore-scripts', '--pack-destination', work], env);
    expect(pack.status, pack.stderr).toBe(0);
    const [packed] = JSON.parse(pack.stdout) as {
      filename: string;
      files: { path: string }[];
    }[];
    const files = packed!.files.map((file) => file.path);
    expect(files).toContain('dist/bin.js');
    expect(files).toContain('dist/ledger/migrations/0001-initial.sql');
    expect(files).toContain('defaults/settings.toml');
    // The examples, with the names filled in (ADR-0031), the license and its notice (NFR-13).
    expect(files).toContain('dist/examples/analyzer/example.toml');
    expect(files).toContain('dist/examples/core/pack.toml');
    expect(files.filter((file) => file.startsWith('dist/examples/')).length).toBeGreaterThan(40);
    expect(files).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE']));
    expect(files.some((file) => file.startsWith('src/') || file.startsWith('test/'))).toBe(false);

    const install = npm(
      [
        'install',
        '--global',
        '--prefix',
        prefix,
        '--prefer-offline',
        path.join(work, packed!.filename),
      ],
      env,
    );
    expect(install.status, install.stderr).toBe(0);
    const app =
      process.platform === 'win32'
        ? path.join(prefix, 'node_modules', PACKAGE_NAME)
        : path.join(prefix, 'lib', 'node_modules', PACKAGE_NAME);
    // Nothing native and no install script that compiles, in what npm actually put there.
    const native = spawnSync(
      process.execPath,
      [path.join(REPO_DIR, 'scripts', 'check-native.mjs'), app],
      { encoding: 'utf8' },
    );
    expect(native.status, native.stderr).toBe(0);
    const before = fingerprint(app);

    // The command npm put on the PATH: a .cmd shim on Windows, run through cmd.exe explicitly.
    const bin =
      process.platform === 'win32'
        ? path.join(prefix, `${COMMAND}.cmd`)
        : path.join(prefix, 'bin', COMMAND);
    // The real agent tools stay out of reach here; real-tools.test.ts runs them.
    const hidden = withoutAgentTools(process.env);
    const run = (args: string[]) =>
      process.platform === 'win32'
        ? spawnSync('cmd.exe', ['/d', '/c', bin, ...args], { encoding: 'utf8', env: hidden })
        : spawnSync(bin, args, { encoding: 'utf8', env: hidden });

    // `--no-check`: no test task on any agent tool (they're out of reach here anyway).
    const init = run(['init', '--no-check', '--colony', home]);
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toContain(`setting up ${home}… done`);
    expect(existsSync(path.join(home, SETTINGS_FILE))).toBe(true);
    const doctor = run(['doctor', '--verbose', '--colony', home]);
    expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
    expect(doctor.stdout).toMatch(/checksum chain verified in full/);
    expect(run(['--version']).stdout.trim()).toBe(pkgVersion());
    const help = run(['analyze', '--help']);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('--ongoing');
    // `analyze` finds the analyzer among the installed app's examples and copies it (FR-14.11);
    // `--ongoing` sets it up and runs nothing.
    const analyze = run(['analyze', '--ongoing', '--colony', home]);
    expect(analyze.status, analyze.stdout + analyze.stderr).toBe(0);
    expect(analyze.stdout).toContain(path.join(app, 'dist', 'examples', 'analyzer'));
    expect(existsSync(path.join(home, 'processes', 'analyzer', 'process.md'))).toBe(true);
    // The license and its notice are installed with it (NFR-13).
    expect(existsSync(path.join(app, 'LICENSE'))).toBe(true);
    expect(existsSync(path.join(app, 'NOTICE'))).toBe(true);
    // Running it never writes into the installed app (FR-15.01).
    expect(fingerprint(app)).toEqual(before);
    // No command installed an agent tool: the throwaway prefix holds this command only (FR-15.08).
    const bins = readdirSync(process.platform === 'win32' ? prefix : path.join(prefix, 'bin'))
      .filter((name) => name !== 'node_modules' && name !== 'etc')
      .map((name) => name.replace(/\.(cmd|ps1)$/, ''));
    expect([...new Set(bins)]).toEqual([COMMAND]);

    // And it runs without installing, with npx.
    const npx = npm(
      [
        'exec',
        '--yes',
        '--prefer-offline',
        `--package=${path.join(work, packed!.filename)}`,
        '--',
        COMMAND,
        '--version',
      ],
      env,
    );
    expect(npx.status, npx.stderr).toBe(0);
    expect(npx.stdout.trim()).toBe(pkgVersion());
    const npxHelp = npm(
      [
        'exec',
        '--yes',
        '--prefer-offline',
        `--package=${path.join(work, packed!.filename)}`,
        '--',
        COMMAND,
        'analyze',
        '--help',
      ],
      env,
    );
    expect(npxHelp.status, npxHelp.stderr).toBe(0);
    expect(npxHelp.stdout).toContain('--ongoing');
  }, 300_000);
});
