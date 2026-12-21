// P03 phase 1: manifests, the one parts loader, `--safe` and `antctl mods` (FR-04.06–FR-04.09,
// FR-04.11, FR-04.12, FR-04.15; ADR-0004, ADR-0005).
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { listMods } from '../src/cli/mods.js';
import { setUpFolder } from '../src/home/setup.js';
import { resolveCaller } from '../src/cli/caller.js';
import { PartsLoader, layerLabel } from '../src/mods/loader.js';
import { parseManifest } from '../src/mods/manifest.js';
import { parseVersion, satisfies } from '../src/mods/semver.js';
import { tempDir } from './helpers.js';
import { manifestText, writePart } from './part-helpers.js';

function loader(home: string, builtIn: string, safe = false): PartsLoader {
  return new PartsLoader({ home, builtInDir: builtIn, safe, appVersion: '0.3.0' });
}

describe('version ranges in manifests (ADR-0005)', () => {
  it('reads versions and ranges', () => {
    expect(parseVersion('1.2.3')).toEqual([1, 2, 3, '']);
    expect(parseVersion('1.2')).toBeUndefined();
    const cases: [string, string, boolean][] = [
      ['0.3.0', '*', true],
      ['0.3.0', '>=0.1.0', true],
      ['0.3.0', '>=0.4.0', false],
      ['0.3.0', '>=0.1 <0.3', false],
      ['0.3.0', '>= 0.1 < 1', true],
      ['0.3.0', '^0.3.0', true],
      ['0.4.0', '^0.3.0', false],
      ['1.9.0', '^1.2', true],
      ['2.0.0', '^1.2', false],
      ['1.2.9', '~1.2.3', true],
      ['1.3.0', '~1.2.3', false],
      ['1.4.2', '1.x', true],
      ['1.4.2', '1.4', true],
      ['1.4.2', '1.4.1', false],
      ['2.0.0', '<1 || >=2', true],
      ['1.0.0-beta', '>=1.0.0', false],
    ];
    for (const [version, range, expected] of cases) {
      expect([version, range, satisfies(version, range)]).toEqual([version, range, expected]);
    }
    expect(satisfies('1.0.0', 'soon')).toBe(false);
  });
});

describe('the manifest, schema 1 (FR-04.12, ADR-0005)', () => {
  function check(text: string, kind: 'adapter' | 'ability' = 'adapter', name = 'tool-a') {
    const dir = path.join(tempDir(), name);
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'index.js'), '');
    writeFileSync(path.join(dir, 'ability.md'), '# the full text\n');
    return () => parseManifest(text, path.join(dir, `${kind}.toml`), kind, dir);
  }

  it('reads the common fields and the kind section', () => {
    const manifest = check(
      manifestText('tool-a', {
        extra:
          'overrides = "claude-code"\ncall_timeout_seconds = 30\n[[adds]]\nkind = "command"\nname = "tool-a-login"',
      }),
    )();
    expect(manifest).toMatchObject({
      name: 'tool-a',
      kind: 'adapter',
      version: '1.0.0',
      supports: '>=0.0.0',
      overrides: 'claude-code',
      callTimeoutMs: 30_000,
      adds: [{ kind: 'command', name: 'tool-a-login' }],
      sections: { adapter: { tool: 'Tool tool-a' } },
    });
    expect(manifest.entry).toMatch(/index\.js$/);
  });

  it('refuses a broken one, naming the line and key', () => {
    const cases: [string, RegExp][] = [
      [manifestText('tool-a').replace('schema = 1', 'schema = 2'), /line 1, key schema: must be 1/],
      [manifestText('other'), /key name: is "other", but the part's folder is "tool-a"/],
      [manifestText('tool-a', { kind: 'ability', entry: null }), /key kind: is "ability"/],
      [
        manifestText('tool-a', { extra: 'colour = "red"' }),
        /line 8, key colour: isn't a manifest key/,
      ],
      [manifestText('tool-a', { entry: 'missing.js' }), /key entry: names missing\.js/],
      [manifestText('tool-a', { entry: '../index.js' }), /key entry: must be a file inside/],
      [manifestText('tool-a', { entry: null }), /key entry: a adapter needs code/],
      [manifestText('tool-a', { extra: '[adapter]\nname = "x"' }), /adapter\.tool/],
      [manifestText('tool-a', { supports: 'soon' }), /must be a version range/],
      [manifestText('tool-a').replace('version = "1.0.0"', 'version = "1"'), /key version/],
      ['schema = 1\nname = "tool-a"\nname = "b"\n', /line 3/],
    ];
    for (const [text, error] of cases) expect(check(text)).toThrow(error);
  });

  it('lets an ability have its needs and per-adapter sections, and no code', () => {
    const text = manifestText('browse', {
      kind: 'ability',
      entry: null,
      extra: '[needs]\nprograms = ["git"]\n[adapters.claude-code]\nflag = "--x"',
    });
    expect(check(text, 'ability', 'browse')().sections).toEqual({
      needs: { programs: ['git'] },
      adapters: { 'claude-code': { flag: '--x' } },
    });
  });
});

describe('the parts loader: override by name (FR-04.08, FR-04.11, FR-04.15; ADR-0004)', () => {
  function setup() {
    const home = tempDir();
    const builtIn = tempDir();
    writePart(builtIn, 'claude-code');
    writePart(builtIn, 'codex');
    return { home, builtIn };
  }

  it('uses a part in your colony instead of the built-in one, and the built-in once it is deleted', async () => {
    const { home, builtIn } = setup();
    const mine = writePart(home, 'claude-code');
    const used = await loader(home, builtIn).resolve('adapter', 'claude-code');
    expect(used?.part.dir).toBe(mine);
    expect(used?.shadows.map((part) => layerLabel(part.layer))).toEqual(['built-in']);
    rmSync(mine, { recursive: true });
    const back = await loader(home, builtIn).resolve('adapter', 'claude-code');
    expect(back?.part.layer.kind).toBe('built-in');
  });

  it("uses a project's part only for that project's work", async () => {
    const { home, builtIn } = setup();
    const mine = writePart(home, 'codex');
    const projectMods = path.join(home, 'team', 'projects', 'web', 'mods');
    const theirs = writePart(projectMods, 'codex');
    const parts = loader(home, builtIn);
    expect((await parts.resolve('adapter', 'codex', 'web'))?.part.dir).toBe(theirs);
    expect((await parts.resolve('adapter', 'codex', 'api'))?.part.dir).toBe(mine);
    expect((await parts.resolve('adapter', 'codex'))?.part.dir).toBe(mine);
  });

  it('refuses a broken manifest with the reason, and falls back to the next part', async () => {
    const { home, builtIn } = setup();
    writePart(home, 'claude-code', { manifest: 'schema = 1\nname = "claude-code"\n' });
    writePart(home, 'only-mine', { supports: '>=9.0.0' });
    const parts = loader(home, builtIn);
    const [folder] = await parts.scan('adapter');
    expect(folder?.map((part) => [part.name, part.refused])).toEqual([
      ['claude-code', expect.stringMatching(/adapter\.toml, key kind: /)],
      [
        'only-mine',
        expect.stringMatching(/works with app versions >=9\.0\.0, and this app is 0\.3\.0/),
      ],
    ]);
    expect((await parts.resolve('adapter', 'claude-code'))?.part.layer.kind).toBe('built-in');
    expect(await parts.resolve('adapter', 'only-mine')).toBeUndefined();
  });

  it('loads nothing from your colony or projects in safe mode', async () => {
    const { home, builtIn } = setup();
    writePart(home, 'claude-code');
    writePart(home, 'extra');
    writePart(path.join(home, 'team', 'projects', 'web', 'mods'), 'codex');
    const safe = loader(home, builtIn, true);
    expect((await safe.resolve('adapter', 'claude-code', 'web'))?.part.layer.kind).toBe('built-in');
    expect((await safe.resolve('adapter', 'codex', 'web'))?.part.layer.kind).toBe('built-in');
    expect(await safe.resolve('adapter', 'extra')).toBeUndefined();
  });

  it('uses a part that names the built-in it overrides under that name', async () => {
    const { home, builtIn } = setup();
    const mine = writePart(home, 'my-claude', { extra: 'overrides = "claude-code"' });
    const effective = await loader(home, builtIn).effective('adapter');
    expect(effective.get('claude-code')?.part.dir).toBe(mine);
    expect(effective.has('my-claude')).toBe(false);
  });

  it('skips files, dot-folders and empty folders, and reads a part with no manifest as refused', async () => {
    const { home, builtIn } = setup();
    mkdirSync(path.join(home, 'adapters', '.cache'), { recursive: true });
    writeFileSync(path.join(home, 'adapters', 'notes.txt'), 'x');
    // A folder with no file in it is no part (e.g. after `history --undo` removed its one file).
    mkdirSync(path.join(home, 'adapters', 'empty', 'inner'), { recursive: true });
    mkdirSync(path.join(home, 'adapters', 'no-manifest'));
    writeFileSync(path.join(home, 'adapters', 'no-manifest', 'index.js'), '');
    const [folder] = await loader(home, builtIn).scan('adapter');
    expect(folder?.map((part) => [part.name, part.refused])).toEqual([
      ['no-manifest', expect.stringMatching(/the part has no manifest; add adapter\.toml/)],
    ]);
  });
});

describe('antctl mods (FR-04.09)', () => {
  async function folder() {
    const home = path.join(tempDir(), 'fleet');
    await setUpFolder(home, resolveCaller({}));
    return home;
  }

  async function mods(home: string, ...args: string[]) {
    let stdout = '';
    let stderr = '';
    const code = await main(['mods', '--colony', home, ...args], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: {},
      cwd: home,
      homedir: tempDir(),
    });
    return { code, stdout, stderr };
  }

  it('lists every addition and override, what each shadows, and refusals', async () => {
    const home = await folder();
    const builtIn = tempDir();
    writePart(builtIn, 'claude-code');
    writePart(home, 'claude-code');
    writePart(home, 'my-tool');
    writePart(home, 'broken', { manifest: 'nope' });
    writePart(path.join(home, 'team', 'projects', 'web', 'mods'), 'claude-code');
    const listing = await listMods(loader(home, builtIn));
    expect(
      listing.entries.map((entry) => [entry.name, entry.from, entry.status, entry.shadows]),
    ).toEqual([
      ['broken', 'your colony', 'refused', []],
      ['claude-code', 'your colony', 'in use', ['built-in']],
      ['my-tool', 'your colony', 'in use', []],
      ['claude-code', 'project web', 'in use', ['your colony', 'built-in']],
    ]);
    const forApi = await listMods(loader(home, builtIn), 'api');
    expect(forApi.entries.map((entry) => entry.from)).toEqual([
      'your colony',
      'your colony',
      'your colony',
    ]);
  });

  it('prints them, and in safe mode says only built-in parts load', async () => {
    const home = await folder();
    writePart(home, 'my-tool');
    writePart(home, 'broken', { manifest: 'nope' });
    const plain = await mods(home);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toMatch(/^adapter\/broken +your colony +refused: .*adapter\.toml/m);
    expect(plain.stdout).toMatch(/^adapter\/my-tool 1\.0\.0 +your colony +adds it$/m);
    const safe = await mods(home, '--safe');
    expect(safe.stdout).toMatch(/^safe mode: only the built-in parts load/);
    expect(safe.stdout).not.toMatch(/my-tool/);
    const json = await mods(home, '--json', '--project', 'web');
    expect(JSON.parse(json.stdout).entries).toHaveLength(2);
    expect((await mods(home, '--project', '../x')).code).toBe(2);
  });
});
