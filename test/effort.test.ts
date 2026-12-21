// P04 phase 6: effort per run (ADR-0017; FR-08.23, FR-08.24, FR-15.04): one scale, the level a run
// uses on its lane, the default in the settings file, and each lane's levels in lanes.toml. The
// adapters' levels and settings are tested in agent-tools.test.ts and adapter-runs.test.ts, a run's
// effort in runtime.test.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHECK_EFFORT, EFFORTS, effortUsed, effortsFrom } from '../src/lanes/effort.js';
import { parseLanes } from '../src/lanes/lanes-file.js';
import { SETTINGS_FILE } from '../src/name.js';
import { DEFAULT_SETTINGS, loadSettings } from '../src/settings/settings.js';
import { folder } from './work-helpers.js';

const LANE = '[lanes."a/x"]\ntool = "a"\nmodel = "x"\nvendor = "v"\npool = "p"\ntier = "mid"\n';

describe('the scale and the level used (FR-08.24)', () => {
  it('uses the asked level when the lane lists it', () => {
    for (const effort of EFFORTS) expect(effortUsed(effort, EFFORTS)).toBe(effort);
  });

  it('uses the nearest listed level, the lower one on a tie', () => {
    const toXhigh = ['low', 'medium', 'high', 'xhigh'] as const;
    expect(effortUsed('max', toXhigh)).toBe('xhigh');
    expect(effortUsed('medium', ['low', 'high'])).toBe('low');
    expect(effortUsed('xhigh', ['low', 'medium', 'max'])).toBe('max');
    expect(effortUsed('high', ['low', 'max'])).toBe('low');
    expect(effortUsed('low', ['high', 'xhigh'])).toBe('high');
    // `max` is always the highest listed, whatever order the lane lists them in.
    expect(effortUsed('max', ['medium', 'low'])).toBe('medium');
  });

  it('uses none for a lane with no levels', () => {
    expect(effortUsed('high', [])).toBeNull();
    expect(effortUsed('high', undefined)).toBeNull();
  });

  it('keeps only the levels on the scale, lowest first', () => {
    expect(effortsFrom(['ultra', 'max', 'low', 'low', 'minimal', 3])).toEqual(['low', 'max']);
    expect(CHECK_EFFORT).toBe('low');
  });
});

describe('the default effort in the settings file (FR-08.23, FR-15.04)', () => {
  it('is medium, written by init with its comment, and changeable', async () => {
    const home = await folder();
    const file = path.join(home, SETTINGS_FILE);
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^# The effort a run gets when whoever starts it names none/m);
    expect(text).toMatch(/offers\.\neffort = "medium"\n/);
    expect(DEFAULT_SETTINGS.runs.effort).toBe('medium');
    writeFileSync(file, text.replace('effort = "medium"', 'effort = "xhigh"'));
    expect((await loadSettings(home)).settings.runs.effort).toBe('xhigh');
    writeFileSync(file, text.replace('effort = "medium"', 'effort = "ultra"'));
    const broken = await loadSettings(home);
    expect(broken.settings.runs.effort).toBe('medium');
    expect(broken.error?.message).toMatch(
      /key runs\.effort: must be one of low, medium, high, xhigh, max/,
    );
  });
});

describe("a lane's levels in lanes.toml (FR-08.24)", () => {
  it('reads them, takes a missing list as none, and refuses a level off the scale', () => {
    expect(parseLanes(LANE).lanes['a/x']?.efforts).toEqual([]);
    expect(parseLanes(`${LANE}efforts = ["low", "high"]\n`).lanes['a/x']?.efforts).toEqual([
      'low',
      'high',
    ]);
    expect(() => parseLanes(`${LANE}efforts = ["ultra"]\n`)).toThrow(
      /key lanes\.a\/x\.efforts\.0: must be one of low, medium, high, xhigh, max/,
    );
  });
});
