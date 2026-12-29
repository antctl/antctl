// P58 (FR-15.04, FR-06.02): no setting is skipped without a word, and a project's worktrees can go
// in any folder that is safe for them.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { unknownSettings } from '../src/settings/unknown.js';
import { parseToml } from '../src/files/toml.js';
import { unknownKeys } from '../src/files/unknown-keys.js';
import { SettingsFileSchema } from '../src/settings/settings.js';
import { fleet, ok } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli, projectFolder } from './work-helpers.js';

/** Puts `line` under `table` of the colony's settings. */
function set(home: string, table: string, line: string): void {
  const file = path.join(home, 'antctl.toml');
  const text = readFileSync(file, 'utf8');
  if (text.includes(`\n[${table}]\n`)) {
    writeFileSync(file, text.replace(`\n[${table}]\n`, `\n[${table}]\n${line}\n`));
  } else appendFileSync(file, `\n[${table}]\n${line}\n`);
}

describe('a setting nothing reads (P58)', () => {
  it('is named with its line and the nearest right name', () => {
    const text = '[runs]\nturn_minuts = 5\n';
    expect(unknownKeys(SettingsFileSchema, parseToml(text, 'antctl.toml'), text)).toEqual([
      { key: 'runs.turn_minuts', line: 2, near: 'turn_minutes' },
    ]);
  });

  it('is in status and doctor; one antctl wrote itself, earlier, is only a note', async () => {
    const home = await fleet([]);
    expect(await unknownSettings(home)).toEqual([]);
    set(home, 'ledger', 'keep_file_history = true');
    expect(await unknownSettings(home)).toMatchObject([{ retired: true }]);
    expect(await ok(home, ['status'])).not.toContain('keep_file_history');
    set(home, 'runs', 'turn_minuts = 5');
    expect(await ok(home, ['status'])).toContain('turn_minuts');
    expect((await cli(home, ['doctor'])).stdout).toMatch(/turn_minuts[^]*turn_minutes/);
  });

  it('is none of the defaults', () => {
    const text = readFileSync(path.join(REPO_DIR, 'defaults', 'settings.toml'), 'utf8').replace(
      /\{\{\w+\}\}/g,
      'x',
    );
    expect(unknownKeys(SettingsFileSchema, parseToml(text, 'settings.toml'), text)).toEqual([]);
  });

  it('is never one of the schema: every key has a reader in the code', () => {
    const src = path.join(REPO_DIR, 'src');
    const code = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((one) => one.isFile() && one.name.endsWith('.ts') && one.name !== 'settings.ts')
      .map((one) => readFileSync(path.join(one.parentPath, one.name), 'utf8'))
      .join('\n');
    const schema = readFileSync(path.join(src, 'settings', 'settings.ts'), 'utf8');
    interface Shape {
      type: string;
      entries?: Record<string, Shape>;
      wrapped?: Shape;
    }
    const keys: string[] = [];
    const walk = (shape: Shape): void => {
      if (shape.wrapped) return walk(shape.wrapped);
      for (const [key, inner] of Object.entries(shape.entries ?? {})) {
        keys.push(key);
        walk(inner);
      }
    };
    walk(SettingsFileSchema as unknown as Shape);
    expect(keys.length).toBeGreaterThan(30);
    // A key is written once, with the name the code reads it by; that name is used somewhere else.
    const unread = keys.filter((key) => {
      const name =
        new RegExp(`\\b${key}: (?:key|maybe|minutes|\\w+)\\(\\s*'(\\w+)'`).exec(schema)?.[1] ?? key;
      return !new RegExp(`\\b${name}\\b`).test(code);
    });
    expect(unread).toEqual([]);
  });

  it('a limit written into a file by hand is named with the command that sets it', async () => {
    const home = await fleet(['ana']);
    const file = path.join(home, 'persons', 'ana', 'person.toml');
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replace('[limits]\n', '[limits]\nmax_effort = "low"\n'));
    const doctor = (await cli(home, ['doctor'])).stdout;
    expect(doctor).toContain('max_effort');
    expect(doctor).toContain('antctl limit');
  });
});

describe("a project's worktree folder (P58)", () => {
  it('is kept for the project, and refused inside a project or your colony', async () => {
    const home = await fleet([]);
    const web = projectFolder(home, 'web');
    await ok(home, ['project', 'add', 'web', web]);
    const good = path.join(tempDir(), 'trees');
    mkdirSync(good, { recursive: true });
    await ok(home, ['project', 'set', 'web', '--worktrees', good]);
    expect(await ok(home, ['project', 'show', 'web'])).toContain('trees');

    const refused = async (folder: string): Promise<void> => {
      mkdirSync(folder, { recursive: true });
      const result = await cli(home, ['project', 'set', 'web', '--worktrees', folder]);
      expect(result.code, folder).not.toBe(0);
    };
    await refused(path.join(web, 'trees'));
    await refused(path.join(home, 'trees'));
    // A file with rules above it is no reason to refuse: no agent gets that file (P70).
    const ruled = path.join(tempDir(), 'ruled');
    mkdirSync(path.join(ruled, 'trees'), { recursive: true });
    writeFileSync(path.join(ruled, 'AGENTS.md'), 'Other rules.\n');
    await ok(home, ['project', 'set', 'web', '--worktrees', path.join(ruled, 'trees')]);

    await ok(home, ['project', 'set', 'web', '--worktrees', 'default']);
    expect(await ok(home, ['project', 'show', 'web'])).not.toContain(good);
  });
});
