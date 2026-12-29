// P11 phase 8: the examples folder (FR-16.01–FR-16.05, FR-16.07; ADR-0031; P11 points 0.14, 0.15).
// Examples are folders with `example.toml` and `files/`, in packs with `pack.toml`, checked against
// what the app ships; an empty or missing examples folder leaves the harness working; creating from
// an example's `files/` records where it came from and is then an ordinary person or process; parts
// copied from two examples registering one global name both fail to load and doctor names them;
// example code imports only what any modification may, and the harness names no example.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { checkClashes, checkExamples } from '../src/doctor/examples.js';
import { examplesIndex, examplesText } from '../src/example/index.js';
import { exampleOfFiles, readExamples } from '../src/example/manifest.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';
import { core, fleet, ok } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const HEAD = (name: string, version = '1.0.0'): string[] => [
  'schema = 1',
  `name = "${name}"`,
  `version = "${version}"`,
  `${COMMAND} = ">=0.0.0"`,
];

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A pack folder with its `pack.toml`. */
function pack(root: string, name: string): string {
  const dir = path.join(root, name);
  write(
    path.join(dir, 'pack.toml'),
    [...HEAD(name), `description = "the ${name} pack"`, ''].join('\n'),
  );
  return dir;
}

/** A hook part's folder inside an example's files/, carrying the example's name and version. */
function hookPart(
  files: string,
  name: string,
  example: string,
  options: { version?: string; adds?: string } = {},
): void {
  const dir = path.join(files, 'hooks', name);
  write(
    path.join(dir, 'hook.toml'),
    [
      ...HEAD(name),
      'kind = "hook"',
      `description = "the ${name} step"`,
      'entry = "index.js"',
      `example = "${example}"`,
      `example_version = "${options.version ?? '1.0.0'}"`,
      ...(options.adds ? [`adds = [${options.adds}]`] : []),
      '',
      '[hook]',
      'events = ["request.raised"]',
      '',
    ].join('\n'),
  );
  write(path.join(dir, 'index.js'), 'export function after() { return { actions: [] }; }\n');
}

/** An example folder: its manifest, and its files. */
function example(
  dir: string,
  name: string,
  kind: string,
  options: { lines?: string[]; files?: Record<string, string>; version?: string } = {},
): string {
  const folder = path.join(dir, name);
  write(
    path.join(folder, 'example.toml'),
    [
      ...HEAD(name, options.version),
      `kind = "${kind}"`,
      `description = "a sample ${name}"`,
      ...(options.lines ?? []),
      '',
    ].join('\n'),
  );
  mkdirSync(path.join(folder, 'files'), { recursive: true });
  for (const [file, text] of Object.entries(options.files ?? {})) {
    write(path.join(folder, 'files', file), text);
  }
  return folder;
}

/** A pack `demo` with a valid person (bringing a step) and process. */
function demoExamples(): { root: string; person: string; process: string } {
  const root = path.join(tempDir(), 'examples');
  const demo = pack(root, 'demo');
  const person = example(demo, 'helper', 'person', {
    lines: [
      'parts = [{ kind = "hook", name = "helper-step" }]',
      '',
      '[suggests]',
      'tier = "cheap"',
      'fallback_tiers = ["mid"]',
      'abilities = ["learning"]',
    ],
    files: { 'person.md': '# Helper\nHelps.\n', 'procedures/help.md': '# Help\n' },
  });
  hookPart(path.join(person, 'files'), 'helper-step', 'demo/helper');
  const process = example(demo, 'nightly', 'process', {
    lines: [
      '',
      '[suggests]',
      'mode = "ongoing"',
      'schedule = "0 2 * * *"',
      'skip_if = "unchanged"',
    ],
    files: { 'process.md': '# Nightly\nLooks at the day.\n' },
  });
  return { root, person, process };
}

describe('the examples folder and manifests (FR-16.01–FR-16.03, ADR-0031)', () => {
  it('a valid pack and its examples load, and the index lists them by <pack>/<name>', async () => {
    const { root } = demoExamples();
    const { examples, packs } = await readExamples(root);
    expect(packs).toEqual([{ name: 'demo', folder: path.join(root, 'demo'), problems: [] }]);
    expect(examples.map((one) => [one.name, one.problems])).toEqual([
      ['demo/helper', []],
      ['demo/nightly', []],
    ]);
    expect(examplesIndex(root).map((one) => `${one.name} (${one.kind})`)).toEqual([
      'demo/helper (person)',
      'demo/nightly (process)',
    ]);
  });

  it('an example naming an ability the app doesn’t ship, or a part that isn’t its, fails validation', async () => {
    const root = path.join(tempDir(), 'examples');
    const demo = pack(root, 'demo');
    example(demo, 'dreamer', 'person', {
      lines: ['', '[suggests]', 'abilities = ["telepathy"]'],
      files: { 'person.md': '# Dreamer\n' },
    });
    const stray = example(demo, 'stray', 'setup', { files: { 'rules.md': '# Rules\n' } });
    hookPart(path.join(stray, 'files'), 'unlisted', 'demo/stray');
    const wrong = example(demo, 'wrong', 'setup', {
      lines: ['parts = [{ kind = "hook", name = "mislabelled" }]'],
    });
    hookPart(path.join(wrong, 'files'), 'mislabelled', 'demo/other');
    example(demo, 'badkind', 'gadget');
    const flowless = example(demo, 'flowless', 'process', { files: { 'notes.txt': 'x' } });
    const { examples } = await readExamples(root);
    const problems = (name: string): string =>
      examples.find((one) => one.name === `demo/${name}`)!.problems.join('; ');
    expect(problems('dreamer')).toMatch(/ability telepathy, which the app doesn't ship/);
    expect(problems('stray')).toMatch(/hooks\/unlisted isn't in its parts/);
    expect(problems('wrong')).toMatch(/example = "demo\/wrong"/);
    expect(problems('badkind')).toMatch(/kind/);
    expect(problems('flowless')).toMatch(/notes\.txt doesn't belong|needs its files\/process\.md/);
    expect(flowless).toBeTruthy();
    const findings = await checkExamples(root);
    expect(findings[0]).toMatchObject({ level: 'ok', message: '0 of 5 example(s) load' });
    expect(findings.filter((one) => one.level === 'warning')).toHaveLength(5);
  });

  it('with no examples folder the harness starts with no error; the index says none are installed (FR-16.01)', async () => {
    const missing = path.join(tempDir(), 'no-examples-here');
    expect(examplesIndex(missing)).toEqual([]);
    expect(examplesText([])).toContain('No examples are installed with this app.');
    expect(await checkExamples(missing)).toEqual([
      { check: 'examples', level: 'ok', message: 'no examples are installed with this app' },
    ]);
    const home = await folder();
    let stdout = '';
    const io = {
      stdout: (text: string) => void (stdout += text),
      stderr: () => undefined,
      env: {},
      cwd: home,
      homedir: tempDir(),
      examplesDir: missing,
    };
    expect(await main(['here', '--full', '--colony', home], io)).toBe(0);
    expect(stdout).toContain('No examples are installed with this app.');
    stdout = '';
    expect(await main(['doctor', '--verbose', '--colony', home], io)).toBe(0);
    expect(stdout).toMatch(/^ok +no examples are installed with this app$/m);
  });
});

describe('copying from an example (FR-16.05, ADR-0031 point 4)', () => {
  it('create --files from an example records where it came from, leaves its parts out, and is then ordinary', async () => {
    const { person, process } = demoExamples();
    const home = await fleet([]);
    const out = await ok(home, [
      'create',
      'person',
      'hal',
      '--lane',
      'claude-code/haiku',
      '--files',
      path.join(person, 'files'),
    ]);
    expect(out).toContain('copied from example demo/helper@1.0.0');
    expect(out).toContain('the example also brings hooks/helper-step/');
    expect(readFileSync(path.join(home, 'persons', 'hal', 'procedures', 'help.md'), 'utf8')).toBe(
      '# Help\n',
    );
    expect(readdirSync(path.join(home, 'persons', 'hal'))).not.toContain('hooks');
    await ok(home, [
      'create',
      'process',
      'night',
      '--report-to',
      'you',
      '--schedule',
      '0 2 * * *',
      '--files',
      path.join(process, 'files'),
    ]);
    const plain = path.join(tempDir(), 'plain');
    write(path.join(plain, 'person.md'), '# Plain\n');
    await ok(home, ['create', 'person', 'pat', '--lane', 'claude-code/haiku', '--files', plain]);
    const ledger = await core(home);
    try {
      const created = await ledger.history({});
      const body = (type: string, name: string) =>
        created.find((row) => row.type === type && (row.body as { name: string }).name === name)!
          .body as Record<string, unknown>;
      expect(body('person.created', 'hal')).toMatchObject({
        from: 'demo/helper@1.0.0',
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(body('process.created', 'night')).toMatchObject({ from: 'demo/nightly@1.0.0' });
      expect(body('person.created', 'pat')).not.toHaveProperty('from');
    } finally {
      await ledger.close();
    }
    // Nothing from the example is loaded: its step isn't one of yours (FR-16.05).
    const loader = new PartsLoader({ home });
    expect((await loader.effective('hook')).has('helper-step')).toBe(false);
    expect(exampleOfFiles(plain)).toBeUndefined();
  });
});

describe('global names within examples (FR-16.07, ADR-0031 point 6)', () => {
  it('two copied parts of different examples registering one output type both fail to load, and doctor names them', async () => {
    const home = await folder();
    const adds = '{ kind = "output-type", name = "ticket" }';
    hookPart(home, 'ticket-step', 'first/one', { adds });
    hookPart(home, 'other-step', 'second/two', { adds });
    hookPart(home, 'fine-step', 'first/one');
    const loader = new PartsLoader({ home });
    const hooks = await loader.effective('hook');
    expect([...hooks.keys()]).toEqual(['fine-step']);
    const [scanned] = await loader.scan('hook');
    expect(scanned!.find((part) => part.name === 'ticket-step')?.clash).toMatch(
      /output-type ticket, as hook\/other-step \(from example second\/two\)/,
    );
    const findings = await checkClashes(home);
    expect(findings.map((one) => one.message).sort()).toEqual([
      expect.stringMatching(/^hook\/other-step \(hooks\/other-step\) doesn't load/),
      expect.stringMatching(/^hook\/ticket-step \(hooks\/ticket-step\) doesn't load/),
    ]);
    let stdout = '';
    await main(['doctor', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
      env: {},
      cwd: home,
      homedir: tempDir(),
      examplesDir: path.join(tempDir(), 'none'),
    });
    expect(stdout).toMatch(/^problem +hook\/ticket-step .*registers the output-type ticket/m);
    expect((await cli(home, ['mods'])).stdout).toMatch(
      /ticket-step[^\n]*registers the output-type ticket/,
    );
  });
});

/** Every file under `dir`, with its path. */
function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
}

/**
 * The imports in an example's code that reach past what any modification may use (FR-16.04,
 * ADR-0031 point 3): only Node's own modules and files inside the same example.
 */
export function privateImports(examplesDir: string): string[] {
  const out: string[] = [];
  for (const file of filesUnder(examplesDir).filter((one) => /\.(m?js|ts)$/.test(one))) {
    const text = readFileSync(file, 'utf8');
    const specifiers = [
      ...text.matchAll(/\bimport\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g),
      ...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
      ...text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]!);
    const example = path.dirname(path.dirname(path.dirname(file)));
    for (const specifier of specifiers) {
      if (specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.')) {
        const target = path.resolve(path.dirname(file), specifier);
        if (!path.relative(example, target).startsWith('..')) continue;
      }
      out.push(`${path.relative(examplesDir, file)}: imports ${specifier}`);
    }
  }
  return out;
}

describe('only the public interface (FR-16.04, ADR-0031 point 3)', () => {
  it('the import check catches example code reaching into the harness', () => {
    const root = path.join(tempDir(), 'examples');
    write(
      path.join(root, 'demo', 'bad', 'files', 'hooks', 'bad', 'index.js'),
      "import { readFileSync } from 'node:fs';\nimport { Ledger } from '../../../../../../src/ledger/ledger.js';\nimport x from 'some-package';\nimport './helper.js';\n",
    );
    expect(privateImports(root)).toEqual([
      expect.stringMatching(/imports \.\.\/.*src\/ledger\/ledger\.js$/),
      expect.stringMatching(/imports some-package$/),
    ]);
  });

  it("the app's examples import only Node's modules and their own files", () => {
    expect(privateImports(path.join(REPO_DIR, 'examples'))).toEqual([]);
  });

  it('no harness source names an example, but analyze naming the analyzer', () => {
    const examples = path.join(REPO_DIR, 'examples');
    const names = filesUnder(examples)
      .filter((file) => path.basename(file) === 'example.toml')
      .map((file) => path.relative(examples, path.dirname(file)).split(path.sep).join('/'));
    const sources = filesUnder(path.join(REPO_DIR, 'src')).filter((file) => file.endsWith('.ts'));
    const named: string[] = [];
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      for (const name of names) {
        if (name === 'analyzer' && /[\\/]cli[\\/]analyze\.ts$/.test(file)) continue;
        if (
          text.includes(`'${name}'`) ||
          text.includes(`"${name}"`) ||
          text.includes(`examples/${name}`)
        ) {
          named.push(`${path.relative(REPO_DIR, file)} names ${name}`);
        }
      }
    }
    expect(named).toEqual([]);
  });
});
