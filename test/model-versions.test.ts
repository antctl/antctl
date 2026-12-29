// antctl names no version of a model (FR-08.06, FR-13.20): the groups it ships name families, whose
// newest model of yours takes the place, and no text or list people get names a version. What your
// tools list, and what you wrote yourself, is read as it is.
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { READY_TOOLS } from '../src/adapters/known/index.js';
import { main } from '../src/cli/main.js';
import { LANES_FILE, parseLanes } from '../src/lanes/lanes-file.js';
import { SHIPPED_SIMILAR, similarGroups } from '../src/lanes/similar.js';
import { SETTINGS_FILE } from '../src/name.js';
import { REPO_DIR } from './helpers.js';
import { folder } from './work-helpers.js';

/** A model's family with a number behind it: `Opus 5`, `claude-4-sonnet`, `gpt-6-luna`, `qwen3`. */
const VERSION =
  /\b(?:claude-(?:[a-z]+-)?\d|(?:opus|sonnet|haiku|fable|gemini|gpt|grok|qwen|deepseek|llama|glm|kimi)[- ]?[kv]?\d)/i;

const lanesText = (...models: [name: string, tier: string][]): string =>
  models
    .map(([name, tier]) => {
      const [tool, model] = name.split('/');
      return `[lanes."${name}"]\ntool = "${tool}"\nmodel = "${model}"\nvendor = "acme"\npool = "plan"\ntier = "${tier}"\n`;
    })
    .join('\n');

const lanes = (...models: [name: string, tier: string][]) => parseLanes(lanesText(...models));

/** The files under `dir` with one of these endings. */
function filesOf(dir: string, endings: string[]): string[] {
  return (readdirSync(path.join(REPO_DIR, dir), { recursive: true }) as string[])
    .filter((name) => endings.includes(path.extname(name)))
    .map((name) => path.join(dir, name));
}

/** The lines of `file` that name a version; in code, comments may explain one. */
function versionsIn(file: string): string[] {
  const code = /\.(ts|tsx|mjs)$/.test(file);
  return readFileSync(path.join(REPO_DIR, file), 'utf8')
    .split('\n')
    .map((line, at) => ({ line: line.trim(), at: at + 1 }))
    .filter(({ line }) => !(code && /^(\/\/|\/?\*)/.test(line)) && VERSION.test(line))
    .map(({ line, at }) => `${file}:${at}: ${line}`);
}

describe('the shipped groups of equal models', () => {
  const strong = (...models: [string, string][]) => similarGroups(lanes(...models)).get('strong')!;

  it('give a family its newest model, by number and not by letter', () => {
    const group = strong(
      ['antigravity/gemini-4-neon', 'strong'],
      ['antigravity/gemini-10-neon', 'strong'],
      ['antigravity/gemini-4.5-neon', 'strong'],
    );
    expect(group.models[0]).toBe('antigravity/gemini-10-neon');
    // The older ones are still there, by their level.
    expect(group.models).toHaveLength(3);
  });

  it("take a date for no version, and leave out a model whose tier isn't confirmed", () => {
    const group = strong(
      ['antigravity/claude-opus-5-20250929', 'strong'],
      ['antigravity/claude-opus-5-5', 'strong'],
      ['antigravity/claude-opus-9', 'unconfirmed'],
    );
    expect(group.models[0]).toBe('antigravity/claude-opus-5-5');
    expect(group.models).not.toContain('antigravity/claude-opus-9');
  });

  it('take a group of yours as written, with or without a version', () => {
    const mine = lanes(['codex/gpt-6-luna', 'cheap'], ['codex/gpt-7-luna', 'cheap']);
    const models = (...written: string[]) =>
      similarGroups(mine, { own: written }).get('own')!.models;
    expect(models('codex/gpt-6-luna')).toEqual(['codex/gpt-6-luna']);
    expect(models('codex/gpt-*-luna')).toEqual(['codex/gpt-7-luna']);
    // Its tool may be left out, as with a whole name.
    expect(models('gpt-*-luna')).toEqual(['codex/gpt-7-luna']);
  });

  it.each([
    [
      'a letter before it',
      'x/deepseek-v*-flash',
      ['x/deepseek-v4.1-flash', 'x/deepseek-v10-flash'],
    ],
    ['no dash before it', 'x/qwen*-coder', ['x/qwen3-coder', 'x/qwen4-coder']],
    ['another number before it', 'x/stage-1-*', ['x/stage-1-2', 'x/stage-1-10']],
    ['a later date', 'x/opus-*', ['x/opus-5-20250929', 'x/opus-5-20260115']],
    ['a date with dashes', 'x/gpt-*', ['x/gpt-5-2025-08-07', 'x/gpt-5-2026-01-15']],
    ['no date, which is the newest', 'x/opus-*', ['x/opus-5-5-20250929', 'x/opus-5-5']],
    ['a version over a date', 'x/opus-*', ['x/opus-5-20260115', 'x/opus-5-5-20250929']],
  ])('find the newest with %s, in either order', (_, star, [older, newer]) => {
    for (const both of [
      [older!, newer!],
      [newer!, older!],
    ]) {
      const have = lanes(...both.map((name): [string, string] => [name, 'mid']));
      expect(similarGroups(have, { own: [star] }).get('own')!.models).toEqual([newer]);
    }
  });

  it('take a model with no confirmed tier only in a group of yours, and only when no other fits', () => {
    const own = (have: ReturnType<typeof lanes>) =>
      similarGroups(have, { own: ['codex/gpt-*-luna'] }).get('own')!.models;
    const open: [string, string] = ['codex/gpt-7-luna', 'unconfirmed'];
    expect(own(lanes(open))).toEqual(['codex/gpt-7-luna']);
    expect(own(lanes(open, ['codex/gpt-6-luna', 'cheap']))).toEqual(['codex/gpt-6-luna']);
    expect(similarGroups(lanes(open)).get('cheap')!.models).toEqual([]);
  });
});

describe('a group of yours with a *', () => {
  it('is shown with it, and keeps it when another model is added or removed', async () => {
    const home = await folder();
    writeFileSync(
      path.join(home, LANES_FILE),
      lanesText(
        ['claude-code/haiku', 'cheap'],
        ['codex/gpt-6-luna', 'cheap'],
        ['codex/gpt-7-luna', 'cheap'],
      ),
    );
    const settings = path.join(home, SETTINGS_FILE);
    appendFileSync(settings, '\n[similar]\ncheap = ["codex/gpt-*-luna", "x/gemini-*-hydrogen"]\n');
    const similar = async (...args: string[]): Promise<string> => {
      let said = '';
      const code = await main(['lane', 'similar', ...args, '--colony', home], {
        stdout: (text) => void (said += text),
        stderr: (text) => void (said += text),
        env: process.env,
        cwd: home,
        homedir: homedir(),
      });
      return `${code} ${said}`;
    };
    const written = (): string => /^cheap = .*$/m.exec(readFileSync(settings, 'utf8'))![0];

    const shown = await similar();
    expect(shown).toMatch(/codex\/gpt-7-luna .*the newest codex\/gpt-\*-luna/);
    expect(shown).toContain('x/gemini-*-hydrogen  no model of yours yet');

    expect(await similar('cheap', 'add', 'haiku')).toMatch(/^0 /);
    expect(written()).toBe(
      'cheap = ["codex/gpt-*-luna", "x/gemini-*-hydrogen", "claude-code/haiku"]',
    );
    expect(await similar('cheap', 'remove', 'x/gemini-*-hydrogen')).toMatch(/^0 /);
    expect(written()).toBe('cheap = ["codex/gpt-*-luna", "claude-code/haiku"]');
    // The one a * stands for goes with it; one it doesn't stand for isn't in the group.
    expect(await similar('cheap', 'remove', 'gpt-6-luna')).toContain("isn't in cheap");
    expect(await similar('cheap', 'remove', 'gpt-7-luna')).toMatch(/^0 /);
    expect(written()).toBe('cheap = ["claude-code/haiku"]');
    expect(await similar('cheap', 'add', 'gpt-*-luna')).toMatch(/^0 /);
    expect(written()).toBe('cheap = ["claude-code/haiku", "gpt-*-luna"]');
    // Written by its short name, it is there already.
    writeFileSync(settings, readFileSync(settings, 'utf8').replace(written(), 'cheap = ["haiku"]'));
    expect(await similar('cheap', 'add', 'claude-code/haiku')).toMatch(/^0 /);
    expect(written()).toBe('cheap = ["haiku"]');
    expect(await similar('cheap', 'add', 'x/none-*')).toMatch(/there's no model "x\/none-\*"/);
  });
});

describe('no version of a model is named', () => {
  it('would be seen', () => {
    for (const text of [
      'Opus 5',
      'claude-opus-5-5',
      'claude-4-sonnet',
      'codex/gpt-6-luna',
      'qwen3',
    ])
      expect(text).toMatch(VERSION);
    for (const text of [
      'claude-code/haiku',
      'codex/gpt-*-luna',
      'codex/<model>',
      '15 model(s): opus',
    ])
      expect(text).not.toMatch(VERSION);
  });

  it('in the shipped groups and the ready adapters', () => {
    const names = [
      ...Object.values(SHIPPED_SIMILAR).flat(),
      ...READY_TOOLS.flatMap((tool) => tool.adapter.models.map((model) => model.id)),
    ];
    expect(names.filter((name) => VERSION.test(name))).toEqual([]);
  });

  it('in the code, the defaults, the examples, the README and the docs', () => {
    const files = [
      'README.md',
      ...filesOf('src', ['.ts', '.tsx']),
      ...filesOf('defaults', ['.toml', '.md']),
      ...filesOf('examples', ['.toml', '.md', '.js']),
      ...filesOf('docs', ['.md']),
    ];
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap(versionsIn)).toEqual([]);
  });
});
