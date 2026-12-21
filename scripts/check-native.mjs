// Fails if the installed tree compiles code or holds native code it shouldn't (ADR-0003, ADR-0032,
// NFR-10, NFR-11).
//
// The installed tree is what `npm i` puts on a user's machine: this package's published files and
// its production dependencies, followed recursively. Dev tools (Vitest, ESLint) are not part of it.
// The rule:
// - no package has an install script that compiles code, and none has a `binding.gyp` (npm
//   compiles that on install);
// - only the pseudo-terminal (ADR-0032) and its per-platform packages hold `.node` files; they
//   come ready-built, so those packages have no install script at all;
// - the pseudo-terminal declares a package for each supported OS and CPU, so every supported
//   machine gets a binary.
//
// Usage: node scripts/check-native.mjs [projectDir]   (exit 0 = clean, 1 = a problem found)
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const COMPILING = /node-gyp|prebuild|node-pre-gyp|cmake-js|napi|\bgyp\b|\bmake\b|\bgcc\b|\bcc\b/;

/** The one package allowed native code (ADR-0032), and its ready-built binaries' packages. */
export const PTY_PACKAGE = '@lydell/node-pty';
export const SUPPORTED_PLATFORMS = [
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
];
const platformPackage = (platform) => `${PTY_PACKAGE}-${platform}`;
const PTY_PACKAGES = new Set([PTY_PACKAGE, ...SUPPORTED_PLATFORMS.map(platformPackage)]);

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Finds `name` the way Node does: in node_modules of `fromDir` and each parent. */
function resolvePackageDir(name, fromDir) {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Lists files under `dir` (or `dir` itself when it's a file, as a published `LICENSE` is),
 * skipping nested node_modules (those are checked as packages).
 */
function* walk(dir) {
  if (!statSync(dir).isDirectory()) {
    yield dir;
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

function problemsIn(dir, label, filesToScan) {
  const problems = [];
  const pkg = readJson(path.join(dir, 'package.json'));
  const pty = PTY_PACKAGES.has(pkg.name);
  for (const script of INSTALL_SCRIPTS) {
    const command = pkg.scripts?.[script];
    if (command && COMPILING.test(command)) {
      problems.push(`${label}: "${script}" script compiles code: ${command}`);
    } else if (command && pty) {
      problems.push(`${label}: has a "${script}" script; its binaries must come ready-built`);
    }
  }
  for (const target of filesToScan) {
    if (!existsSync(target)) continue;
    for (const file of walk(target)) {
      const base = path.basename(file);
      if (base.endsWith('.node') && !pty)
        problems.push(`${label}: native module ${path.relative(dir, file)}`);
      if (base === 'binding.gyp')
        problems.push(`${label}: ${path.relative(dir, file)} (compiled on install)`);
    }
  }
  if (pkg.name === PTY_PACKAGE) {
    const declared = pkg.optionalDependencies ?? {};
    for (const platform of SUPPORTED_PLATFORMS) {
      if (!declared[platformPackage(platform)]) {
        problems.push(`${label}: declares no binary package for ${platform}`);
      }
    }
  }
  return problems;
}

export function checkNative(projectDir) {
  const root = realpathSync(projectDir);
  const rootPkg = readJson(path.join(root, 'package.json'));
  const published = (rootPkg.files ?? []).map((f) => path.join(root, f));
  const problems = problemsIn(root, rootPkg.name ?? 'this package', published);

  const seen = new Set([root]);
  let binaries = 0;
  const queue = [{ dir: root, pkg: rootPkg }];
  while (queue.length > 0) {
    const { dir, pkg } = queue.shift();
    const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const name of Object.keys(deps)) {
      const depDir = resolvePackageDir(name, dir);
      if (!depDir) {
        if (!pkg.optionalDependencies?.[name])
          problems.push(`${name}: not installed (run pnpm install)`);
        continue;
      }
      if (seen.has(depDir)) continue;
      seen.add(depDir);
      const depPkg = readJson(path.join(depDir, 'package.json'));
      if (PTY_PACKAGES.has(depPkg.name) && depPkg.name !== PTY_PACKAGE) binaries++;
      problems.push(...problemsIn(depDir, `${depPkg.name}@${depPkg.version}`, [depDir]));
      queue.push({ dir: depDir, pkg: depPkg });
    }
  }
  return { problems, packages: seen.size - 1, binaries };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const projectDir = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url));
  const { problems, packages, binaries } = checkNative(projectDir);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`native check: ${problem}`);
    console.error(
      'native check: failed; antctl must install without compiling anything, and only the pseudo-terminal may hold native code (ADR-0003, ADR-0032).',
    );
    process.exitCode = 1;
  } else {
    const pty =
      binaries > 0
        ? `native code only in ${PTY_PACKAGE}'s ready-built binaries for this machine`
        : 'no native code';
    console.log(`native check: ok (${packages} production packages, ${pty})`);
  }
}
