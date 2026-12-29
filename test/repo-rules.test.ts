// Phase 1 rules the build enforces (ADR-0003, ADR-0028; NFR-10, NFR-11, NFR-12, NFR-16).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { PACKAGE_NAME } from '../src/name.js';
import { BIN, REPO_DIR, runNode, tempDir } from './helpers.js';

const eslint = new ESLint({ cwd: REPO_DIR });

async function lintErrors(code: string, file: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO_DIR, file) });
  return (result?.messages ?? []).filter((m) => m.severity === 2).map((m) => m.message);
}

// The first lint loads the type-aware rules, which under a full run's load can take well over the
// usual 20 s, so the lint tests get more time.
describe('only src/ledger/ may use node:sqlite (NFR-16, ADR-0028)', { timeout: 120_000 }, () => {
  const staticImport =
    "import { DatabaseSync } from 'node:sqlite';\nnew DatabaseSync(':memory:');\n";
  const dynamicImport = "await import('node:sqlite');\nexport {};\n";

  it('fails lint for a static import outside src/ledger/', async () => {
    expect(await lintErrors(staticImport, 'src/cli/bad.ts')).toEqual([
      expect.stringContaining('Only src/ledger/ may use node:sqlite'),
    ]);
  });

  it('fails lint for a dynamic import outside src/ledger/', async () => {
    expect(await lintErrors(dynamicImport, 'src/home/bad.ts')).toEqual([
      expect.stringContaining('Only src/ledger/ may use node:sqlite'),
    ]);
  });

  it('allows both inside src/ledger/', async () => {
    expect(await lintErrors(staticImport, 'src/ledger/db.ts')).toEqual([]);
    expect(await lintErrors(dynamicImport, 'src/ledger/open.ts')).toEqual([]);
  });
});

describe('no shell when spawning (ADR-0003, NFR-12)', { timeout: 120_000 }, () => {
  const shellOption =
    "import { spawn } from 'node:child_process';\nspawn('git', ['status'], { shell: true });\n";

  it('fails lint for a shell option, even in src/ledger/', async () => {
    for (const file of ['src/proc/bad.ts', 'src/ledger/bad.ts']) {
      expect(await lintErrors(shellOption, file)).toEqual([
        expect.stringContaining('Never spawn through a shell'),
      ]);
    }
  });

  it('fails lint for exec and execSync', async () => {
    const code = "import { exec } from 'node:child_process';\nexec('git status');\n";
    expect(await lintErrors(code, 'src/proc/bad.ts')).toEqual([
      expect.stringContaining('exec and execSync run through a shell'),
    ]);
  });
});

describe('what can lose work is written only in the listed files', { timeout: 120_000 }, () => {
  const cases = {
    'Deletes files': "import { rmSync } from 'node:fs';\nrmSync('x');\n",
    '`git add --all` goes through': "export const args = ['add', '--all'];\n",
    '`git merge` and `git reset`': "export const args = ['reset', '--hard'];\n",
    'A copy goes through removeWorktree': "export const args = ['worktree', 'remove', 'x'];\n",
  };

  it('fails lint for each anywhere else', async () => {
    for (const [message, code] of Object.entries(cases)) {
      expect(await lintErrors(code, 'src/cli/bad.ts'), message).toEqual(
        expect.arrayContaining([expect.stringContaining(message)]),
      );
    }
  });
});

describe('no native modules in the installed tree (NFR-10, NFR-11, ADR-0003)', () => {
  const script = path.join(REPO_DIR, 'scripts', 'check-native.mjs');

  function writePackage(dir: string, pkg: object, files: Record<string, string> = {}): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), content);
    }
  }

  /** A project depending on `a`, which depends on `b`; `b` can be made native. */
  function project(b: { files?: Record<string, string>; scripts?: object } = {}): string {
    const root = tempDir();
    writePackage(root, {
      name: 'app',
      files: ['dist'],
      dependencies: { a: '1.0.0' },
      devDependencies: { tool: '1.0.0' },
    });
    writePackage(path.join(root, 'node_modules', 'a'), {
      name: 'a',
      version: '1.0.0',
      dependencies: { b: '1.0.0' },
    });
    writePackage(
      path.join(root, 'node_modules', 'a', 'node_modules', 'b'),
      { name: 'b', version: '1.0.0', scripts: b.scripts ?? {} },
      { 'index.js': '', ...b.files },
    );
    // A dev tool with native code is not part of the installed tree.
    writePackage(
      path.join(root, 'node_modules', 'tool'),
      { name: 'tool', version: '1.0.0' },
      { 'tool.node': 'binary' },
    );
    return root;
  }

  it('passes a clean tree, ignoring dev dependencies', () => {
    const result = runNode([project()], { script });
    expect(result.stdout).toContain('native check: ok (2 production packages');
    expect(result.code).toBe(0);
  });

  it('fails on a .node file in a transitive dependency', () => {
    const result = runNode([project({ files: { 'build/Release/addon.node': 'binary' } })], {
      script,
    });
    expect(result.stderr).toContain('b@1.0.0: native module');
    expect(result.code).toBe(1);
  });

  it('fails on an install script that compiles', () => {
    const result = runNode([project({ scripts: { install: 'node-gyp rebuild' } })], { script });
    expect(result.stderr).toContain('"install" script compiles code');
    expect(result.code).toBe(1);
  });

  it('fails on a binding.gyp (npm compiles it on install)', () => {
    const result = runNode([project({ files: { 'binding.gyp': '{}' } })], { script });
    expect(result.stderr).toContain('binding.gyp');
    expect(result.code).toBe(1);
  });

  it('fails on a .node file in the published files', () => {
    const root = project();
    writePackage(path.join(root, 'dist'), { name: 'x' }, { 'x.node': 'binary' });
    expect(runNode([root], { script }).code).toBe(1);
  });

  it('passes on this repo', () => {
    expect(runNode([REPO_DIR], { script }).code).toBe(0);
  });

  // The pseudo-terminal is the one native part (ADR-0032): ready-built, for every supported OS and CPU.
  const PTY = '@lydell/node-pty';
  const PLATFORMS = [
    'win32-x64',
    'win32-arm64',
    'darwin-x64',
    'darwin-arm64',
    'linux-x64',
    'linux-arm64',
  ];

  /**
   * A project depending on the pseudo-terminal, which declares `declared` platform packages; this
   * machine's one is installed with its binary.
   */
  function withPty(
    options: { declared?: string[]; scripts?: object; platformScripts?: object } = {},
  ): string {
    const root = project();
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies[PTY] = '1.0.0';
    writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
    const declared = options.declared ?? PLATFORMS;
    writePackage(
      path.join(root, 'node_modules', PTY),
      {
        name: PTY,
        version: '1.0.0',
        scripts: options.scripts ?? {},
        optionalDependencies: Object.fromEntries(declared.map((one) => [`${PTY}-${one}`, '1.0.0'])),
      },
      { 'index.js': '' },
    );
    writePackage(
      path.join(root, 'node_modules', `${PTY}-linux-x64`),
      { name: `${PTY}-linux-x64`, version: '1.0.0', scripts: options.platformScripts ?? {} },
      { 'prebuilds/linux-x64/pty.node': 'binary' },
    );
    return root;
  }

  it("passes the pseudo-terminal's ready-built binaries, and only those (ADR-0032)", () => {
    const result = runNode([withPty()], { script });
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`native code only in ${PTY}'s ready-built binaries`);
    expect(result.code).toBe(0);
    const other = withPty();
    writePackage(
      path.join(other, 'node_modules', 'a', 'node_modules', 'b'),
      { name: 'b', version: '1.0.0' },
      { 'addon.node': 'binary' },
    );
    const failed = runNode([other], { script });
    expect(failed.stderr).toContain('b@1.0.0: native module');
    expect(failed.code).toBe(1);
  });

  it('fails when the pseudo-terminal declares no binary for a supported OS and CPU', () => {
    const result = runNode(
      [withPty({ declared: PLATFORMS.filter((one) => one !== 'darwin-arm64') })],
      {
        script,
      },
    );
    expect(result.stderr).toContain(`${PTY}@1.0.0: declares no binary package for darwin-arm64`);
    expect(result.code).toBe(1);
  });

  it('fails when the pseudo-terminal or its binary has an install script', () => {
    const own = runNode([withPty({ scripts: { postinstall: 'node fetch.js' } })], { script });
    expect(own.stderr).toContain(`${PTY}@1.0.0: has a "postinstall" script`);
    expect(own.code).toBe(1);
    const binary = runNode([withPty({ platformScripts: { install: 'node-gyp rebuild' } })], {
      script,
    });
    expect(binary.stderr).toContain(`${PTY}-linux-x64@1.0.0: "install" script compiles code`);
    expect(binary.code).toBe(1);
  });
});

describe('the package', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    bin: Record<string, string>;
    engines: { node: string };
  };

  it('has one bin entry and requires Node 24 (NFR-11)', () => {
    expect(Object.keys(pkg.bin)).toHaveLength(1);
    expect(pkg.engines.node).toBe('>=24');
  });

  it('uses the package name from src/name.ts', () => {
    expect(pkg.name).toBe(PACKAGE_NAME);
  });

  it('prints its version', () => {
    const result = runNode(['--version'], { script: BIN });
    expect(result.stdout.trim()).toBe(pkg.version);
    expect(result.code).toBe(0);
  });
});

describe('the workflows on GitHub', () => {
  it('name each action by its commit, and only a job that builds nothing may publish', () => {
    const dir = path.join(REPO_DIR, '.github', 'workflows');
    for (const file of readdirSync(dir)) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      for (const [, action] of text.matchAll(/\buses:\s*(\S+)/g)) {
        expect(action, file).toMatch(/@[0-9a-f]{40}$/);
      }
      // Each job, from its name to the next one's.
      const jobs = text.slice(text.indexOf('\njobs:')).split(/\n(?= {2}[a-z]+:\n)/);
      for (const job of jobs.filter((one) => one.includes('id-token: write'))) {
        expect(job, file).not.toMatch(/checkout@|pnpm |npm pack|cache: pnpm/);
      }
    }
  });
});
