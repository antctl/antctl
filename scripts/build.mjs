// Compiles src/ to dist/ with tsc over the files already there (an empty dist/ would break a running
// daemon or UI that still loads modules from it), removes compiled files whose source is gone
// so no stale files ship, then copies
// the ledger's SQL migrations next to the compiled module that reads them, and the built-in parts'
// manifests next to their compiled code (dist/parts/<kind>/<name>/), and writes the help table
// (dist/cli/help-table.json, with each command's `reads` spec) from the compiled program, and
// dist/build-id.json (a hash of the compiled JS). The UI's entry, with the UI library and React,
// is also bundled into dist/ui/bundle.js (P28, ADR-0037) before the hash, so the hash covers it.
// Examples are copied to dist/examples/, and files there whose source in examples/ is gone are
// removed. Last, the build fails when an example has a problem, or docs/setups.md or the guide to add a tool is out of date.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
execFileSync(
  process.execPath,
  [
    fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
    '-p',
    'tsconfig.build.json',
  ],
  { cwd: root, stdio: 'inherit' },
);
// UI bundle (P28, ADR-0037): the UI's entry, its modules, the UI library and React as one
// file, so opening the UI reads one file. esbuild is a build-time tool
// only; the package ships plain JavaScript.
{
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  const uiDir = path.join(distDir, 'ui');
  // Six built modules stay outside the bundle and are imported from dist/ (P28 point 1): errors.js,
  // so `instanceof AppError` and the like hold with one copy of the classes, cli/caller.js, whose
  // set of issued callers the ledger checks (a caller made by the CLI side must be accepted by the
  // UI's ledger), and four that find
  // files next to themselves through import.meta.url, and adapters/facts.js, so the bundle and
  // the rest share the colony it was told.
  const staying = [
    'errors.js',
    'cli/caller.js',
    'app.js',
    'ledger/db.js',
    'ledger/chain-pool.js',
    'cli/help-table.js',
    'adapters/facts.js',
  ].map((file) => path.join(distDir, ...file.split('/')));
  const keepOutside = {
    name: 'keep-built-modules-outside',
    setup(b) {
      b.onResolve({ filter: /^\.\.?\// }, (args) => {
        const resolved = path.resolve(args.resolveDir, args.path);
        if (!staying.includes(resolved)) return undefined;
        const relative = path.relative(uiDir, resolved).split(path.sep).join('/');
        return { path: relative, external: true };
      });
    },
  };
  // The UI library's optional devtools import isn't installed: an empty module stands in for it.
  const stubDevtools = {
    name: 'stub-devtools',
    setup(b) {
      b.onResolve({ filter: /^react-devtools-core$/ }, () => ({
        path: 'react-devtools-core',
        namespace: 'antctl-stub',
      }));
      b.onLoad({ filter: /.*/, namespace: 'antctl-stub' }, () => ({
        contents: 'export default {};',
        loader: 'js',
      }));
    },
  };
  await build({
    entryPoints: [path.join(uiDir, 'open.js')],
    outfile: path.join(uiDir, 'bundle.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: true,
    // The UI library in its production form: the one for development draws several times slower.
    define: { 'process.env.NODE_ENV': '"production"' },
    // The UI library's CommonJS dependencies call require() on Node's modules.
    banner: {
      js: "import { createRequire as __antctlCreateRequire } from 'node:module'; const require = __antctlCreateRequire(import.meta.url);",
    },
    external: ['@lydell/node-pty', '@lydell/node-pty/*', 'playwright-core', 'playwright-core/*'],
    plugins: [keepOutside, stubDevtools],
    logLevel: 'warning',
  });
}
// Build id (P25): a hash of the compiled JS, read by the daemon and the thin client; a client of
// another build than the daemon's never uses it.
{
  const hash = createHash('sha256');
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  const files = readdirSync(distDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) {
    hash.update(path.relative(distDir, file).split(path.sep).join('/')).update('\0');
    hash.update(readFileSync(file)).update('\0');
  }
  writeFileSync(
    new URL('../dist/build-id.json', import.meta.url),
    `${JSON.stringify({ build: hash.digest('hex').slice(0, 16) })}\n`,
  );
}
cpSync(
  new URL('../src/ledger/migrations', import.meta.url),
  new URL('../dist/ledger/migrations', import.meta.url),
  { recursive: true },
);
// Built-in parts: everything but the TypeScript sources, with the command and product names filled
// into the manifests (their range key is named after the command) and the abilities' full texts, so
// src/name.ts stays the only place with the name.
const { COMMAND, PRODUCT_NAME, ENV_PREFIX } = await import(
  new URL('../dist/name.js', import.meta.url).href
);
const fill = (text) =>
  text
    .replaceAll('{{command}}', COMMAND)
    .replaceAll('{{product}}', PRODUCT_NAME)
    .replaceAll('{{env_prefix}}', ENV_PREFIX);
const partsSrc = fileURLToPath(new URL('../src/parts', import.meta.url));
const partsOut = fileURLToPath(new URL('../dist/parts', import.meta.url));
if (existsSync(partsSrc)) {
  for (const entry of readdirSync(partsSrc, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.ts')) continue;
    const from = path.join(entry.parentPath, entry.name);
    const to = path.join(partsOut, path.relative(partsSrc, from));
    mkdirSync(path.dirname(to), { recursive: true });
    if (entry.name.endsWith('.toml') || entry.name.endsWith('.md')) {
      writeFileSync(to, fill(readFileSync(from, 'utf8')));
    } else {
      cpSync(from, to);
    }
  }
}
// The shipped adapters' facts (src/adapters/facts.ts) in one file, so a command reads no manifest.
{
  const { readFacts } = await import(new URL('../dist/adapters/facts.js', import.meta.url).href);
  const from = path.join(partsOut, 'adapters');
  const facts = readFacts(from, true);
  const missing = readdirSync(path.join(partsSrc, 'adapters')).filter(
    (name) => !facts.some((one) => one.tool === name),
  );
  if (missing.length > 0) {
    console.error(`adapter facts: can't read the manifest of ${missing.join(', ')}`);
    process.exit(1);
  }
  writeFileSync(
    new URL('../dist/adapters/facts.json', import.meta.url),
    `${JSON.stringify(facts)}\n`,
  );
}
// Examples (ADR-0031): the package's examples/ copied into dist/examples/, every text file with the
// names filled in, so the examples' commands and variables say the product's current name.
const examplesSrc = fileURLToPath(new URL('../examples', import.meta.url));
const examplesOut = fileURLToPath(new URL('../dist/examples', import.meta.url));
const TEXT = /\.(md|toml|js|mjs|json|txt)$/;
mkdirSync(examplesOut, { recursive: true });
if (existsSync(examplesSrc)) {
  for (const entry of readdirSync(examplesSrc, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const from = path.join(entry.parentPath, entry.name);
    const to = path.join(examplesOut, path.relative(examplesSrc, from));
    mkdirSync(path.dirname(to), { recursive: true });
    if (TEXT.test(entry.name)) writeFileSync(to, fill(readFileSync(from, 'utf8')));
    else cpSync(from, to);
  }
}
// Copied examples whose source is gone, and the folders that leaves empty.
{
  const clean = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const to = path.join(dir, entry.name);
      const from = path.join(examplesSrc, path.relative(examplesOut, to));
      if (entry.isDirectory()) {
        clean(to);
        if (!existsSync(from) && readdirSync(to).length === 0) rmSync(to, { recursive: true });
      } else if (!existsSync(from)) {
        rmSync(to, { force: true });
      }
    }
  };
  clean(examplesOut);
}
// Help table (P20 phase 1): every command's help text, taken from the compiled Commander program so
// `--help` and unknown-command suggestions can print without loading it (see src/cli/help-table.ts).
const { COMMANDS, commandProgram } = await import(
  new URL('../dist/cli/main.js', import.meta.url).href
);
const { buildHelpTable } = await import(new URL('../dist/cli/help-table.js', import.meta.url).href);
writeFileSync(
  new URL('../dist/cli/help-table.json', import.meta.url),
  JSON.stringify(buildHelpTable(commandProgram(), COMMANDS)),
);

// Stale compiled files: a .js, .d.ts or map in dist/ whose source in src/ is gone (dist/ isn't
// emptied first), except what the build writes itself and the copied examples.
{
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  const srcDir = fileURLToPath(new URL('../src', import.meta.url));
  const own = new Set(['ui/bundle.js', 'ui/bundle.js.map']);
  for (const entry of readdirSync(distDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const rel = path
      .relative(distDir, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join('/');
    if (own.has(rel) || rel.startsWith('examples/')) continue;
    const base = rel.replace(/(\.d)?\.(js|ts)(\.map)?$/, '');
    if (base === rel) continue;
    if (existsSync(path.join(srcDir, rel))) continue;
    if (['.ts', '.tsx', '.mts'].some((ext) => existsSync(path.join(srcDir, base + ext)))) continue;
    rmSync(path.join(entry.parentPath, entry.name), { force: true });
  }
}

// Every example must pass its check, and the docs pages made from the code must match it.
{
  const { readExamples } = await import(
    new URL('../dist/example/manifest.js', import.meta.url).href
  );
  const { examples, packs } = await readExamples(examplesOut);
  const bad = [...packs, ...examples].filter((one) => one.problems.length > 0);
  for (const one of bad) {
    for (const problem of one.problems) console.error(`example ${one.name}: ${problem}`);
  }
  if (bad.length > 0) process.exit(1);
}
try {
  for (const script of ['scripts/setups-doc.mjs', 'scripts/adapter-doc.mjs']) {
    execFileSync(process.execPath, [script, '--check'], { cwd: root, stdio: 'inherit' });
  }
} catch {
  process.exit(1);
}
