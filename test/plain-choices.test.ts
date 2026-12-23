// Covers FR-13.21: a job with no model named never takes a strong one or one with no tier. And rules
// written as plain text are shown, not only the ones in a list (FR-14.23).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { plainRules, ruleItems } from '../src/agents/rules-text.js';
import { fleet, ok } from './goal-helpers.js';
import { cli } from './work-helpers.js';

describe('a job with no model named', () => {
  it('takes a cheap or mid one, and is refused when only others are left', async () => {
    const home = await fleet([]);
    const file = path.join(home, 'lanes.toml');
    const lanes = readFileSync(file, 'utf8');
    const said = await cli(home, ['assign', 'list the TODOs']);
    expect(said.code, said.stderr).toBe(0);
    for (const tier of ['strong', 'unconfirmed']) {
      writeFileSync(file, lanes.replace(/^tier = .*$/gm, `tier = "${tier}"`));
      const refused = await cli(home, ['assign', 'list the TODOs']);
      expect(refused.code, tier).not.toBe(0);
      expect(refused.stderr).toContain('--lane');
    }
  });
});

describe('rules written as plain text', () => {
  const text =
    '# Rules\n\nAlways answer\nin English.\n\n- One\n  more\n* Two\n\n<!-- a note -->\nBe short.\n';

  it('are found beside the ones in a list', () => {
    expect(ruleItems(text)).toEqual(['One more', 'Two']);
    expect(plainRules(text)).toEqual(['Always answer in English.', 'Be short.']);
    expect(plainRules('# Rules\n\n- One\n')).toEqual([]);
  });

  it('are shown for a person made with them', async () => {
    const home = await fleet([]);
    const lane = ['--lane', 'claude-code/haiku'];
    await ok(home, ['create', 'person', 'ana', ...lane, '--rules', 'Always answer in English.']);
    for (const argv of [
      ['person', 'show', 'ana'],
      ['rule', 'list', 'ana'],
    ]) {
      const shown = await ok(home, argv);
      expect(shown).toContain('Always answer in English.');
      expect(shown).not.toMatch(/rules: \(none\)|has no rules/);
    }
  });
});
