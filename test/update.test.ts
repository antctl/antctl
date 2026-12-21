// P11 phase 12: after an update (FR-04.10, FR-16.06; ADR-0010 point 10, ADR-0031 point 5; P11
// point 0.18). A fake update (a new app version whose built-in adapter you override and whose
// example you copied a person from both changed) makes the next command write one `app.version`
// row and one notice listing both; `mods` marks the override and `status <person>` names the
// example's new version and folder; your files are unchanged; a second command writes nothing more;
// an update that changes neither gives no notice.
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveCaller } from '../src/cli/caller.js';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { setUpFolder } from '../src/home/setup.js';
import { APP_EVENTS, INBOX_EVENTS } from '../src/ledger/ledger.js';
import { BUILT_IN_DIR } from '../src/mods/loader.js';
import { noteAppVersion, type AppFacts } from '../src/mods/update.js';
import { COMMAND } from '../src/name.js';
import { noStore } from './fake-store.js';
import { LANES, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A pack `demo` with two sample persons, `helper` and `steady`, at `version`. */
function demoPack(root: string): void {
  write(
    path.join(root, 'demo', 'pack.toml'),
    [
      'schema = 1',
      'name = "demo"',
      'version = "1.0.0"',
      `${COMMAND} = ">=0.0.0"`,
      'description = "demo"',
      '',
    ].join('\n'),
  );
  for (const name of ['helper', 'steady']) {
    exampleManifest(root, name, '1.0.0');
    write(path.join(root, 'demo', name, 'files', 'person.md'), `# ${name}\nA sample.\n`);
  }
}

function exampleManifest(root: string, name: string, version: string): void {
  write(
    path.join(root, 'demo', name, 'example.toml'),
    [
      'schema = 1',
      `name = "${name}"`,
      `version = "${version}"`,
      `${COMMAND} = ">=0.0.0"`,
      'kind = "person"',
      `description = "a sample ${name}"`,
      '',
    ].join('\n'),
  );
}

/** Every file under `dir` with its contents, from `dir`. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, abs)] = readFileSync(abs, 'utf8');
  }
  return out;
}

interface Kit {
  home: string;
  /** The fake app's built-in parts and examples, which a fake update changes in place. */
  builtIn: string;
  examples: string;
  run: (
    version: string,
    argv: string[],
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
}

async function kit(): Promise<Kit> {
  const work = tempDir();
  const builtIn = path.join(work, 'app', 'parts');
  cpSync(BUILT_IN_DIR, builtIn, { recursive: true });
  const examples = path.join(work, 'app', 'examples');
  demoPack(examples);
  const home = path.join(work, 'fleet');
  const app = (version: string): AppFacts => ({
    version,
    builtInDir: builtIn,
    examplesDir: examples,
  });
  await setUpFolder(home, resolveCaller({}), { app: app('1.0.0') });
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  const run: Kit['run'] = async (version, argv) => {
    let stdout = '';
    let stderr = '';
    const io: Io = {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: {},
      cwd: home,
      homedir: tempDir(),
      credentialStore: noStore,
      appVersion: version,
      builtInDir: builtIn,
      examplesDir: examples,
    };
    const code = await main([...argv, '--colony', home], io);
    return { code, stdout, stderr };
  };
  return { home, builtIn, examples, run };
}

async function ok(
  k: Kit,
  version: string,
  argv: string[],
): Promise<{ stdout: string; stderr: string }> {
  const result = await k.run(version, argv);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return result;
}

/** The `app.version` rows and the inbox items about them. */
async function updates(
  home: string,
): Promise<{ rows: Record<string, unknown>[]; notices: number }> {
  return withCore(home, async (ledger) => {
    const rows = await ledger.history({ type: APP_EVENTS.version });
    const ids = new Set(rows.map((row) => row.id));
    const items = (await ledger.history({ type: INBOX_EVENTS.item })).filter((row) =>
      ids.has(String((row.body as { about?: unknown }).about)),
    );
    return { rows: rows.map((row) => row.body as Record<string, unknown>), notices: items.length };
  });
}

describe('after an update (FR-04.10, FR-16.06, ADR-0010 point 10, ADR-0031 point 5)', () => {
  it('one app.version row and one notice for a changed override and a changed example; mods and status say so; your files are untouched', async () => {
    const k = await kit();
    // Your override of the built-in claude-code adapter, and two persons copied from examples.
    writePart(k.home, 'claude-code', { code: 'export const mine = 1;\n' });
    for (const name of ['helper', 'steady']) {
      await ok(k, '1.0.0', [
        'create',
        'person',
        name,
        '--lane',
        'claude-code/haiku',
        '--files',
        path.join(k.examples, 'demo', name, 'files'),
      ]);
    }
    expect((await updates(k.home)).rows).toHaveLength(1);
    const before = {
      adapter: contents(path.join(k.home, 'adapters')),
      persons: contents(path.join(k.home, 'persons')),
    };

    // The update: the built-in adapter you override and the example you copied helper from change.
    appendFileSync(path.join(k.builtIn, 'adapters', 'claude-code', 'index.js'), '// changed\n');
    exampleManifest(k.examples, 'helper', '1.1.0');

    // Read commands don't check for an update (P20 phase 2); the first command that writes does.
    const first = await ok(k, '1.1.0', ['lane', 'pause', 'claude-code/haiku']);
    expect(first.stderr).toContain(
      `note: ${COMMAND} was updated to 1.1.0: 1 override(s) and 1 copied example(s) are affected`,
    );
    const { rows, notices } = await updates(k.home);
    expect(rows).toHaveLength(2);
    expect(notices).toBe(1);
    const row = rows[1]!;
    expect(row).toMatchObject({
      version: '1.1.0',
      previous: '1.0.0',
      changed: ['adapter/claude-code'],
      examples_changed: ['demo/helper'],
      overrides: [
        {
          part: 'adapter/claude-code',
          overrides: 'adapter/claude-code',
          where: 'adapters/claude-code',
        },
      ],
      copies: [
        {
          copy: 'person:helper',
          example: 'demo/helper',
          copied: '1.0.0',
          now: '1.1.0',
          folder: path.join(k.examples, 'demo', 'helper'),
        },
      ],
    });
    expect(Object.keys(row.parts as object)).toContain('adapter/claude-code');
    expect(row.examples).toEqual({ 'demo/helper': '1.1.0', 'demo/steady': '1.0.0' });

    // The one notice, in your inbox.
    const inbox = (await ok(k, '1.1.0', ['inbox'])).stdout;
    expect(inbox).toContain(`${COMMAND} was updated from 1.0.0 to 1.1.0`);

    // `mods` marks the override with the built-in's folder to compare with.
    const mods = (await ok(k, '1.1.0', ['mods'])).stdout;
    expect(mods).toMatch(/adapter\/claude-code .*the built-in changed in 1\.1\.0: compare with /);
    expect(mods).toContain(path.join(k.builtIn, 'adapters', 'claude-code'));

    // `status <person>` names the example's new version and folder; the unchanged copy says so.
    const helper = (await ok(k, '1.1.0', ['status', 'helper'])).stdout;
    expect(helper).toContain(
      `copied from example demo/helper 1.0.0; this app has 1.1.0: compare with ${path.join(k.examples, 'demo', 'helper')}`,
    );
    const steady = (await ok(k, '1.1.0', ['status', 'steady'])).stdout;
    expect(steady).toContain('copied from example demo/steady 1.0.0 (the same in this app)');

    // Nothing in your colony changed.
    expect(contents(path.join(k.home, 'adapters'))).toEqual(before.adapter);
    expect(contents(path.join(k.home, 'persons'))).toEqual(before.persons);

    // The commands after it wrote nothing more.
    expect(await updates(k.home)).toEqual({ rows, notices: 1 });

    // An update that changes neither (a built-in you don't override, an example you didn't copy).
    appendFileSync(path.join(k.builtIn, 'adapters', 'codex', 'index.js'), '// changed\n');
    write(
      path.join(k.examples, 'demo', 'newcomer', 'example.toml'),
      readFileSync(path.join(k.examples, 'demo', 'steady', 'example.toml'), 'utf8').replace(
        'steady',
        'newcomer',
      ),
    );
    const quiet = await ok(k, '1.2.0', ['lane', 'resume', 'claude-code/haiku']);
    expect(quiet.stderr).not.toContain('was updated');
    const after = await updates(k.home);
    expect(after.rows).toHaveLength(3);
    expect(after.rows[2]).toMatchObject({
      version: '1.2.0',
      changed: ['adapter/codex'],
      examples_changed: ['demo/newcomer'],
      overrides: [],
      copies: [],
    });
    expect(after.notices).toBe(1);
  });

  it('a part copied from an example is listed when its example changes; a retired copy is not', async () => {
    const k = await kit();
    // A step copied by hand from an example keeps the example's name and version (ADR-0031 §4).
    writePart(k.home, 'helper-step', {
      kind: 'hook',
      extra: 'example = "demo/helper"\nexample_version = "1.0.0"',
    });
    await ok(k, '1.0.0', [
      'create',
      'person',
      'steady',
      '--lane',
      'claude-code/haiku',
      '--files',
      path.join(k.examples, 'demo', 'steady', 'files'),
    ]);
    await ok(k, '1.0.0', ['retire', 'person', 'steady']);
    exampleManifest(k.examples, 'helper', '2.0.0');
    exampleManifest(k.examples, 'steady', '2.0.0');
    await ok(k, '2.0.0', ['lane', 'pause', 'claude-code/haiku']);
    const { rows, notices } = await updates(k.home);
    expect(rows.at(-1)).toMatchObject({
      copies: [{ copy: 'hook/helper-step', example: 'demo/helper', copied: '1.0.0', now: '2.0.0' }],
      overrides: [],
    });
    expect(notices).toBe(1);
  });

  it('two commands opening the ledger on a new version write one row (P11 point 0.18)', async () => {
    const k = await kit();
    const app: AppFacts = { version: '3.0.0', builtInDir: k.builtIn, examplesDir: k.examples };
    await withCore(k.home, async (ledger) => {
      const [latest] = await ledger.history({ type: APP_EVENTS.version, limit: 1 });
      // Another command wrote its row first: this one, comparing with the older row, writes none.
      expect(await noteAppVersion(ledger, k.home, app)).toBeDefined();
      expect(
        await ledger.recordAppVersion({ version: '3.0.0' }, latest!.id, false),
      ).toBeUndefined();
      expect(await noteAppVersion(ledger, k.home, app)).toBeUndefined();
    });
    expect((await updates(k.home)).rows.map((row) => row.version)).toEqual(['1.0.0', '3.0.0']);
  });
});
