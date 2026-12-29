// What of a run's commands looks like the same one again (FR-11.38): the program that really runs is
// compared, not the words the command begins with.
import { describe, expect, it } from 'vitest';
import { DoingTracker } from '../src/runs/doing.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';

/** What looks odd after these commands ran one after another, 31 s each. */
function odd(commands: readonly string[]): string[] {
  let now = Date.parse('2030-01-01T00:00:00.000Z');
  const tracker = new DoingTracker(() => now);
  const line = (type: string, item: object): void => {
    tracker.line(1, 'out', JSON.stringify({ type, message: { content: [item] } }));
  };
  commands.forEach((command, n) => {
    line('assistant', { type: 'tool_use', id: `c${n}`, name: 'Bash', input: { command } });
    now += 31_000;
    line('user', { type: 'tool_result', tool_use_id: `c${n}`, content: '' });
  });
  return tracker.odd(DEFAULT_SETTINGS.watch).map((finding) => finding.key);
}

describe('commands that are much the same (FR-11.38)', () => {
  it.each([
    ['a file written', (n: number) => `cat > f${n} <<'E'\ntext ${n}\nE`],
    ['a program from the input', (n: number) => `node <<'E'\nrun(${n})\nE`],
    ['a program in a variable', (n: number) => `S=$(cygpath -m "$TEMP")/s; node $S/${n}.mjs`],
    ['a value a command gives', (n: number) => `P=$(cygpath -m $TEMP)/p${n} && cat "$P"`],
    ['a loop', (n: number) => `for v in a b; do tool${n} $v; done`],
    ['a function', (n: number) => `r(){ name=$1; tool${n} "$name"; }; r a`],
    ['only the time', (n: number) => `date +%s%${n}`],
  ])("aren't: %s", (_, command) => {
    expect(odd([1, 2, 3].map(command))).toEqual([]);
  });

  it('are: the same program behind what only prepares it', () => {
    expect(
      odd([
        'date; . ./env.sh && pnpm exec vitest run a',
        'cd repo && source env.sh; vitest run b',
        'X="$(node -p "1; 2")" vitest run c',
      ]),
    ).toEqual(['vitest run']);
    expect(odd(['npm run build a', 'pnpm run build b', 'pnpm build c'])).toEqual(['pnpm build']);
  });
});
