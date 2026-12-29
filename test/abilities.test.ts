// P08 phase 1: ability manifests, the short index, declared limit keys, needs resolution, the first
// built-in abilities and output types as parts (FR-04.01–FR-04.05, FR-03.03, FR-10.10, FR-10.16;
// ADR-0005 point 3, ADR-0008 point 1, ADR-0009 §2, ADR-0025).
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { indexEntries, indexText } from '../src/abilities/index.js';
import { declareLoadedKeys } from '../src/abilities/load.js';
import { needKinds, resolveNeeds } from '../src/abilities/needs.js';
import { abilityProblem } from '../src/agents/load.js';
import { coreCaller } from '../src/cli/caller.js';
import { buildContext } from '../src/context/build.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import type { LanesFile } from '../src/lanes/lanes-file.js';
import { openLedger } from '../src/ledger/ledger.js';
import { currentLimits } from '../src/limits/limits.js';
import { atMost, declareKeys, isKnownLimitKey, parseLimit } from '../src/limits/keys.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';
import { checkReport } from '../src/reports/report.js';
import { loadOutputTypes } from '../src/reports/types.js';
import { tempDir } from './helpers.js';
import { manifestText } from './part-helpers.js';
import { cli, folder } from './work-helpers.js';

afterEach(() => declareKeys([]));

const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"

[lanes."codex/gpt-6-luna"]
tool = "codex"
model = "gpt-6-luna"
vendor = "openai"
pool = "chatgpt-plan"
tier = "cheap"
`;

async function fleet(): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  return home;
}

/** Writes an ability folder under `root` (your colony or a project's `mods/`); returns it. */
function ability(
  root: string,
  name: string,
  options: { extra?: string; text?: string | null; description?: string } = {},
): string {
  const dir = path.join(root, 'abilities', name);
  mkdirSync(dir, { recursive: true });
  let manifest = manifestText(name, { kind: 'ability', entry: null, extra: options.extra ?? '' });
  if (options.description) {
    manifest = manifest.replace(`"the ${name} part"`, JSON.stringify(options.description));
  }
  writeFileSync(path.join(dir, 'ability.toml'), manifest);
  if (options.text !== null) {
    writeFileSync(path.join(dir, 'ability.md'), options.text ?? `# ${name}\n\nFULL-TEXT-${name}\n`);
  }
  return dir;
}

const DB_QUERY = `
[needs]
programs = ["node"]
credentials = ["db-password"]

[needs.server]
command = ["\${node}", "\${app}/server.js", "--max", "\${limit.max_rows}"]
env = { DB_FOLDER = "\${task_folder}" }

[adapters.claude-code]
note = "x"

[limits.max_rows]
type = "number"
default = 100
help = "the most rows one query may return"

[limits.write]
type = "bool"
help = "whether it may write"
`;

describe('ability manifests (FR-04.01, ADR-0005 point 3)', () => {
  it('loads one with needs, adapters and limits, and refuses one without ability.md, with why', async () => {
    const home = await folder();
    ability(home, 'db-query', { extra: DB_QUERY });
    ability(home, 'no-text', { text: null });
    const loader = new PartsLoader({ home });
    const found = await loader.resolve('ability', 'db-query');
    expect(found?.part.manifest.sections).toMatchObject({
      needs: {
        programs: ['node'],
        server: { command: ['${node}', '${app}/server.js', '--max', '${limit.max_rows}'] },
      },
      limits: { max_rows: { type: 'number', default: 100 } },
    });
    expect(await loader.resolve('ability', 'no-text')).toBeUndefined();
    const mods = await cli(home, ['mods']);
    expect(mods.code, mods.stderr).toBe(0);
    expect(mods.stdout).toMatch(/ability\/db-query 1\.0\.0 +your colony +adds it/);
    expect(mods.stdout).toMatch(
      /ability\/no-text +your colony +refused: .*ability\.toml: the ability has no ability\.md; write its full text/,
    );
  });

  it('names the line and key of a bad section', async () => {
    const cases: [string, RegExp][] = [
      [
        '[needs]\nprograms = ["git status"]',
        /key needs\.programs\.0: must be a plain program name/,
      ],
      ['[needs]\nshell = true', /key needs\.shell/],
      [
        '[needs.server]\ncommand = ["${python}"]',
        /line 8, key needs\.server\.command\.0: \$\{python\} isn't a placeholder/,
      ],
      [
        '[needs.server]\ncommand = ["x", "${limit.rows}"]',
        /\$\{limit\.rows\} names no key in \[limits\]/,
      ],
      [
        '[limits.rows]\ntype = "list"\ntighter = "lower"\nhelp = "x"',
        /key limits\.rows\.tighter: a list has no tighter/,
      ],
      [
        '[limits.rows]\ntype = "number"\ntighter = "true"\nhelp = "x"',
        /must be lower or higher for a number/,
      ],
      [
        '[limits.rows]\ntype = "number"\ndefault = "many"\nhelp = "x"',
        /key limits\.rows\.default: is a number/,
      ],
      ['[limits.rows]\ntype = "colour"\nhelp = "x"', /key limits\.rows\.type: must be one of list/],
      ['[limits.Rows]\ntype = "number"\nhelp = "x"', /must be lowercase/],
    ];
    for (const [extra, error] of cases) {
      const home = tempDir();
      ability(home, 'bad', { extra });
      const [folderLayer] = await new PartsLoader({ home }).scan('ability');
      expect(folderLayer?.[0]?.refused, extra).toMatch(error);
    }
  });

  it('can be given to a person, and needs the abilities it names (FR-04.03)', async () => {
    const home = await fleet();
    ability(home, 'db-query', { extra: DB_QUERY });
    ability(home, 'reports', { extra: '[needs]\nabilities = ["db-query"]\nweb = true' });
    ability(home, 'loop-a', { extra: '[needs]\nabilities = ["loop-b"]' });
    ability(home, 'loop-b', { extra: '[needs]\nabilities = ["loop-a"]' });
    ability(home, 'orphan', { extra: '[needs]\nabilities = ["missing"]' });
    const made = await cli(home, [
      'create',
      'person',
      'ana',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'reports',
    ]);
    expect(made.code, made.stderr).toBe(0);
    // `reports` needs `db-query`, which says how only claude-code turns it on.
    const onCodex = await cli(home, [
      'create',
      'person',
      'bo',
      '--lane',
      'codex/gpt-6-luna',
      '--ability',
      'reports',
    ]);
    expect(onCodex.code).toBe(EXIT.usage);
    expect(onCodex.stderr).toMatch(/ability "db-query" says how claude-code turn it on, not codex/);
    const looping = await cli(home, [
      'create',
      'person',
      'cy',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'loop-a',
    ]);
    expect(looping.stderr).toMatch(/abilities loop-a → loop-b → loop-a need each other in a loop/);
    const orphan = await cli(home, [
      'create',
      'person',
      'di',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'orphan',
    ]);
    expect(orphan.stderr).toMatch(/ability "orphan" needs "missing", and there's no such ability/);

    const parts = await new PartsLoader({ home }).effective('ability');
    const resolved = resolveNeeds(parts, ['reports']);
    expect('needs' in resolved && resolved.needs).toMatchObject({
      abilities: ['reports', 'db-query'],
      programs: ['node'],
      web: true,
      credentials: ['db-password'],
      servers: [{ ability: 'db-query', env: { DB_FOLDER: '${task_folder}' } }],
    });
    expect('needs' in resolved && needKinds(resolved.needs)).toEqual([
      'program',
      'tool-server',
      'credential',
      'web',
    ]);
    const lanes = {
      lanes: { 'claude-code/haiku': { tool: 'claude-code' } },
    } as unknown as LanesFile;
    expect(abilityProblem(parts, 'reports', lanes, 'claude-code/haiku')).toBeUndefined();
  });
});

describe('the short index (FR-04.02, ADR-0008 point 1)', () => {
  async function contextOf(home: string, own: string[], project?: string): Promise<string> {
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const loader = new PartsLoader({ home });
      return (
        await buildContext(ledger, {
          home,
          agent: { kind: 'person', name: 'ana' },
          ...(project ? { project } : {}),
          brief: 'THE-BRIEF',
          lane: { name: 'claude-code/haiku', vendor: 'anthropic' },
          instructionFiles: [],
          abilities: { parts: await loader.effective('ability', project), own },
        })
      ).text;
    } finally {
      await ledger.close();
    }
  }

  it('sits after the layers and before the brief, holds no full text, and marks the agent’s own', async () => {
    const home = await fleet();
    ability(home, 'db-query', { extra: DB_QUERY, description: 'Queries the shop database' });
    ability(home, 'reports', { extra: '[needs]\nabilities = ["db-query"]' });
    const text = await contextOf(home, ['reports']);
    const index = text.indexOf('## Abilities');
    expect(index).toBeGreaterThan(text.indexOf('## Layer 2'));
    expect(index).toBeLessThan(text.indexOf('## Layer 5'));
    expect(text).toContain("Read an ability's full text only when you're about to use it.");
    // The folder that holds the abilities is named once, above their lines (P87 point 6).
    expect(text).toContain(
      'It is in `<name>/ability.md` under the folder its line is listed under.',
    );
    const folder = `\nIn ${path.join(home, 'abilities')}:\n`;
    expect(text.split(folder)).toHaveLength(2);
    const listed = text.slice(text.indexOf(folder) + folder.length).split('\n\n')[0]!;
    expect(listed).toContain('- db-query (given to you): Queries the shop database\n');
    expect(text).not.toContain(path.join(home, 'abilities', 'db-query'));
    expect(text).toMatch(/- reports \(given to you\): /);
    expect(text).toMatch(/- channels: Messages, assigning work/);
    expect(text).not.toContain('FULL-TEXT-');
  });

  it('picks up a new ability with no other step, keeps it after its writer is retired, and shows a project’s only in its runs', async () => {
    const home = await fleet();
    expect(await contextOf(home, [])).not.toContain('- fresh');
    // Written straight into your colony, as a run would write it (FR-04.05).
    ability(home, 'fresh', { description: 'Something new' });
    expect(await contextOf(home, [])).toContain('- fresh: Something new');
    const made = await cli(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    expect(made.code, made.stderr).toBe(0);
    const retired = await cli(home, ['retire', 'person', 'ana']);
    expect(retired.code, retired.stderr).toBe(0);
    expect(await contextOf(home, [])).toContain('- fresh: Something new');

    const added = await cli(home, ['project', 'add', 'shop', tempDir()]);
    expect(added.code, added.stderr).toBe(0);
    ability(path.join(home, 'team', 'projects', 'shop', 'mods'), 'shop-deploy');
    expect(await contextOf(home, [], 'shop')).toContain('- shop-deploy: ');
    expect(await contextOf(home, [])).not.toContain('- shop-deploy');

    const printed = await cli(home, ['mods', '--index', '--project', 'shop']);
    expect(printed.code, printed.stderr).toBe(0);
    expect(printed.stdout).toMatch(/^## Abilities/);
    expect(printed.stdout).toContain('- shop-deploy: ');
    expect(printed.stdout).toContain('- front-doors: How a run reaches antctl');
  });

  it('is empty with no abilities, and a bare lane gets none', async () => {
    expect(indexText([])).toBe('');
    const home = await folder();
    const entries = indexEntries(
      await new PartsLoader({ home, builtInDir: tempDir() }).effective('ability'),
    );
    expect(entries).toEqual([]);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const bare = await buildContext(ledger, {
        home,
        agent: { kind: 'bare' },
        brief: 'B',
        lane: { name: 'claude-code/haiku', vendor: 'anthropic' },
        instructionFiles: [],
        abilities: { parts: await new PartsLoader({ home }).effective('ability'), own: [] },
      });
      expect(bare.text).not.toContain('## Abilities');
    } finally {
      await ledger.close();
    }
  });
});

describe('declared limit keys (FR-03.03, ADR-0009 §2)', () => {
  it('compares each type the way its manifest says', () => {
    declareKeys([
      { ability: 'db', key: 'rows', type: 'number', help: 'h' },
      { ability: 'db', key: 'floor', type: 'number', tighter: 'higher', help: 'h' },
      { ability: 'db', key: 'write', type: 'bool', help: 'h' },
      { ability: 'db', key: 'review', type: 'bool', tighter: 'true', help: 'h' },
      { ability: 'db', key: 'tables', type: 'list', help: 'h' },
      { ability: 'db', key: 'disk', type: 'size', help: 'h' },
    ]);
    expect(atMost('db.rows', 10, 20)).toBe(true);
    expect(atMost('db.rows', 30, 20)).toBe(false);
    expect(atMost('db.floor', 30, 20)).toBe(true);
    expect(atMost('db.write', false, true)).toBe(true);
    expect(atMost('db.write', true, false)).toBe(false);
    expect(atMost('db.review', true, false)).toBe(true);
    expect(atMost('db.tables', ['a'], ['a', 'b'])).toBe(true);
    expect(atMost('db.tables', ['c'], ['a', 'b'])).toBe(false);
    expect(parseLimit('db.disk', '2 gb')).toBe('2GB');
    expect(atMost('db.disk', '500MB', '1GB')).toBe(true);
    expect(() => parseLimit('db.rows', 'many')).toThrow(/db\.rows is a number/);
    // A key set once stays readable after its ability is gone: equal or not.
    declareKeys([]);
    expect(isKnownLimitKey('db.rows')).toBe(false);
    expect(atMost('db.rows', 10, 10)).toBe(true);
    expect(atMost('db.rows', 10, 20)).toBe(false);
  });

  it('is set on a person with `limit set`, held to its creations, and an unknown key lists the known ones', async () => {
    const home = await fleet();
    ability(home, 'db-query', { extra: DB_QUERY });
    const made = await cli(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    expect(made.code, made.stderr).toBe(0);
    const set = await cli(home, ['limit', 'set', 'ana', 'db-query.max_rows', '50']);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toMatch(/^set db-query\.max_rows = 50 on person:ana/);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      expect((await currentLimits(ledger, 'person:ana')).get('db-query.max_rows')?.value).toBe(50);
    } finally {
      await ledger.close();
    }
    const copy = await cli(home, ['status', 'ana', '--json']);
    expect(copy.code, copy.stderr).toBe(0);
    const unknown = await cli(home, ['limit', 'set', 'ana', 'db-query.colour', 'red']);
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.stderr).toMatch(/"db-query\.colour" isn't a limit key of a person or process/);
    expect(unknown.stderr).toMatch(/db-query\.max_rows, db-query\.write/);
    // A creation can't be given a looser value than its creator holds (the creator here is you,
    // who holds none), and a key's value must parse.
    const bad = await cli(home, ['limit', 'set', 'ana', 'db-query.max_rows', 'lots']);
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.stderr).toMatch(/db-query\.max_rows is a number/);
    // The keys come from what's loaded: with the ability gone, setting it is refused, removing works.
    rmSync(path.join(home, 'abilities', 'db-query'), { recursive: true });
    const gone = await cli(home, ['limit', 'set', 'ana', 'db-query.max_rows', '10']);
    expect(gone.code).toBe(EXIT.usage);
    const removed = await cli(home, ['limit', 'remove', 'ana', 'db-query.max_rows']);
    expect(removed.code, removed.stderr).not.toBe(EXIT.usage);
  });

  it('are declared from your colony, the app and each project', async () => {
    const home = await fleet();
    ability(home, 'db-query', { extra: DB_QUERY });
    const added = await cli(home, ['project', 'add', 'shop', tempDir()]);
    expect(added.code, added.stderr).toBe(0);
    ability(path.join(home, 'team', 'projects', 'shop', 'mods'), 'shop-deploy', {
      extra: '[limits.targets]\ntype = "list"\nhelp = "where it may deploy"',
    });
    const keys = await declareLoadedKeys(new PartsLoader({ home }));
    expect(keys.map((key) => `${key.ability}.${key.key}`).sort()).toEqual([
      'db-query.max_rows',
      'db-query.write',
      'shop-deploy.targets',
    ]);
    expect(keys.find((key) => key.key === 'max_rows')?.default).toBe(100);
  });
});

describe('output types are parts (FR-10.10, ADR-0025)', () => {
  it('reads a report against the loaded types: yours by its type, an unregistered one as unknown', async () => {
    const home = await folder();
    const dir = path.join(home, 'output-types', 'chart');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'output-type.toml'),
      manifestText('chart', {
        kind: 'output-type',
        entry: null,
        extra: '[output-type]\nvalue = "url"\nexample = "chart https://example.com/c.png"',
      }),
    );
    const types = await loadOutputTypes(new PartsLoader({ home }));
    expect([...types.keys()].sort()).toEqual([
      'chart',
      'commit',
      'doc',
      'file',
      'pr',
      'review',
      'tests',
      'url',
    ]);
    expect(types.get('pr')).toMatchObject({ value: 'url', outcome: true });
    const fields = {
      status: 'done',
      summary: 's',
      unsure: 'none',
      next: 'none',
      outputs: 'chart https://example.com/c.png; widget blue; pr https://github.com/o/r/pull/1',
    };
    expect(checkReport(fields, Date.now(), types)).toMatchObject({
      ok: true,
      report: {
        outputs: [
          { type: 'chart', value: 'https://example.com/c.png' },
          { type: 'unknown', value: 'widget blue' },
          { type: 'pr', value: 'https://github.com/o/r/pull/1', outcome: true },
        ],
      },
    });
    // Without the part, `chart` is kept as unknown and the report stays valid.
    expect(checkReport(fields)).toMatchObject({
      ok: true,
      report: { outputs: [{ type: 'unknown', value: 'chart https://example.com/c.png' }, {}, {}] },
    });
    expect(
      checkReport({ ...fields, outputs: 'chart not-a-link' }, Date.now(), types),
    ).toMatchObject({
      ok: false,
    });
  });

  it('ships the built-in types, abilities and the cli front door (FR-04.04, FR-10.16)', async () => {
    const home = await folder();
    const loader = new PartsLoader({ home });
    expect([...(await loader.effective('ability')).keys()].sort()).toEqual([
      'browser',
      'channels',
      'computer-use',
      'credentials',
      'dependency-stores',
      'disk-cleanup',
      'front-doors',
      'learning',
      'other-vendor-review',
      'processes',
      'pull-requests',
      'setup-recipe',
      'tests-and-checks',
      'web-search',
      'worktrees',
    ]);
    const door = await loader.resolve('front-door', 'cli');
    expect(door?.part.manifest.sections).toEqual({ 'front-door': { tag: 'cli' } });
    const text = await cli(home, ['mods', '--index']);
    expect(text.stdout).toContain(`How a run reaches antctl: the ${COMMAND} command in its shell`);
  });
});
