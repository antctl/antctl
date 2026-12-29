// What a flow an agent writes for its job can't allow (FR-03.23): spending money, and more of your own
// setup than the setting in force gives. Read from the flow as it is parsed, however a key is written.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../src/errors.js';
import { fleet, liveRun, ok } from './goal-helpers.js';
import { cli } from './work-helpers.js';

const step = (line: string): string =>
  `[[step]]\nwho = "claude-code/haiku"\ndoes = "Look."\n${line}\n`;

describe('a flow an agent starts from its own text (FR-03.23)', () => {
  it('is refused when it spends money or adds to your own setup, and not for less', async () => {
    const home = await fleet(['ana']);
    const { env } = await liveRun(home, 'person:ana');
    const start = async (line: string) => {
      const file = path.join(home, 'flows', 'job.toml');
      writeFileSync(file, step(line));
      return cli(home, ['flow', 'start', '-f', file], env);
    };
    for (const line of [
      'paid_use = true',
      '"paid_use" = true',
      '"own_setup" = ["all", "accounts"]',
      'own_setup = ["Mail"]',
    ]) {
      const refused = await start(line);
      expect(refused.code, line).toBe(EXIT.refused);
      expect(refused.stderr, line).toContain('only you can run');
    }
    for (const line of ['own_setup = "all"', '"own_setup" = "none"', 'paid_use = false']) {
      expect((await start(line)).code, line).not.toBe(EXIT.refused);
    }
    // A process's own setting counts, however the step names it.
    await ok(home, [
      'create',
      'process',
      'nightly',
      '--report-to',
      'you',
      '--messages',
      '--about',
      'Looks.',
    ]);
    const settings = path.join(home, 'processes', 'nightly', 'process.toml');
    writeFileSync(settings, 'own_setup = "none"\n' + readFileSync(settings, 'utf8'));
    for (const who of ['nightly', 'process:nightly']) {
      const file = path.join(home, 'flows', 'job.toml');
      writeFileSync(file, step('own_setup = "all"').replace('claude-code/haiku', who));
      const refused = await cli(home, ['flow', 'start', '-f', file], env);
      expect(refused.stderr, who).toContain('only you can run');
      expect(refused.code, who).toBe(EXIT.refused);
    }
  }, 60_000);
});
