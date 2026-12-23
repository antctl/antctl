// P55 phase 4: `antctl ask`. Which models are asked, what of a reply is the answer, and what is
// printed for one that said nothing.
// Covers FR-09.44.
import { describe, expect, it } from 'vitest';
import { answerText, modelsToAsk } from '../src/cli/ask.js';
import { readLanes } from '../src/lanes/lanes-file.js';
import { PartsLoader } from '../src/mods/loader.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { tempDir } from './helpers.js';
import { fleet, ok, withCore } from './goal-helpers.js';

describe('the answer in a reply (P55)', () => {
  it('is what stands before the report block', () => {
    expect(answerText('Yes.\n\nBecause of X.\n\nSTATUS: done\nSUMMARY: said yes')).toBe(
      'Yes.\n\nBecause of X.',
    );
    expect(answerText('Yes.\n\n```\nSTATUS: done\nSUMMARY: x\n```')).toBe('Yes.');
    expect(answerText('Yes.\n\n**STATUS:** done')).toBe('Yes.');
    expect(answerText('STATUS: done\nSUMMARY: x')).toBe('');
    expect(answerText('The status is fine.')).toBe('The status is fine.');
  });
});

describe('the models asked (P55)', () => {
  it('are the cheapest ready one of each vendor, and the rest is named', async () => {
    const home = await fleet([]);
    await ok(home, ['project', 'add', 'shop', tempDir()]);
    await withCore(home, async (ledger) => {
      const assign = {
        ledger,
        home,
        lanes: (await readLanes(home)).file,
        agents: [],
        loader: new PartsLoader({ home }),
        settings: DEFAULT_SETTINGS,
      };
      const ask = (named?: string[]) =>
        modelsToAsk(ledger, assign, { named, project: 'shop', effort: 'medium' });
      const none = await ask();
      expect(none.lanes).toEqual([]);
      expect(none.left).toContainEqual({ vendor: 'openai', why: 'none ready' });
      for (const lane of ['claude-code/haiku', 'codex/luna']) {
        await ledger.setLaneStates([{ lane, state: 'ready' }]);
      }
      expect((await ask()).lanes).toEqual(['claude-code/haiku', 'codex/luna']);
      expect(await ask(['codex/luna'])).toEqual({ lanes: ['codex/luna'], left: [] });
    });
  });
});
