// The tables of `status` in a terminal: they fit its width, breaking between words.
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import type { Context } from '../src/cli/context.js';
import { fittedTable, table } from '../src/cli/status.js';
import { noStore } from './fake-store.js';
import { addGoal, fleet } from './goal-helpers.js';
import { tempDir } from './helpers.js';

const ROWS = [
  ['running', 'kind', 'task', 'for', 'model'],
  ['4ac6e576', 'command', '0c41cd21 watch-the-shop: listen to the orders', '8m 41s', 'cmd/local'],
  ['21288071', 'command', 'ebebbcaa short', '6m 55s', 'cmd/local'],
];

describe('a table in a terminal', () => {
  it('stays as it was where it fits, and where no width is known', () => {
    const plain = table(ROWS);
    expect(plain).toHaveLength(3);
    expect(plain[2]).toBe(`21288071  command  ${'ebebbcaa short'.padEnd(45)}  6m 55s  cmd/local`);
    expect(table(ROWS, 200)).toEqual(plain);
  });

  it('takes a cell of very many words', () => {
    expect(table([['a '.repeat(200_000).trim()]], 80).length).toBeGreaterThan(1000);
  });

  it("is as wide as the caller's terminal, never as the helper's", () => {
    const lines = (env: NodeJS.ProcessEnv, more: object = {}): number =>
      fittedTable({ io: { env, isTerminal: true }, ...more } as Context)(ROWS).length;
    const wide = table(ROWS).length;
    expect(lines({ COLUMNS: '60' })).toBeGreaterThan(wide);
    if (process.platform === 'win32') expect(lines({ columns: '60' })).toBeGreaterThan(wide);
    const own = process.stdout.columns;
    process.stdout.columns = 60;
    try {
      for (const bad of ['-1', '0', 'x', '']) {
        expect(lines({ COLUMNS: bad }), bad).toBe(lines({ COLUMNS: '60' }));
        expect(lines({ COLUMNS: bad }, { ledger: {} }), `the helper, ${bad}`).toBe(wide);
      }
    } finally {
      process.stdout.columns = own;
    }
  });

  it('goes on under its own column instead of breaking a word', () => {
    const cell = (text: string): string => text.padEnd(22);
    expect(table(ROWS, 60)).toEqual([
      `running   kind     ${cell('task')}  for     model`,
      `4ac6e576  command  ${cell('0c41cd21')}  8m 41s  cmd/local`,
      `                   watch-the-shop: listen`,
      `                   to the orders`,
      `21288071  command  ${cell('ebebbcaa short')}  6m 55s  cmd/local`,
    ]);
  });

  it('breaks a name after its `-` or `/` when its spaces are not enough', () => {
    const rows = [
      ['agent', 'model'],
      ['translations-checker', 'claude-code/haiku'],
    ];
    expect(table(rows, 34)).toEqual([
      `${'agent'.padEnd(16)}  model`,
      `${'translations-'.padEnd(16)}  claude-code/`,
      `${'checker'.padEnd(16)}  haiku`,
    ]);
  });
});

describe('`antctl status` in a terminal of 80 columns', () => {
  it('fits its tables in it', async () => {
    const name = 'accessibility-and-translations-checker';
    const home = await fleet([name]);
    await addGoal(home, ['Check every page of the shop for its words and its colours']);
    let stdout = '';
    const code = await main(['status', '--all', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
      env: { COLUMNS: '80' },
      cwd: home,
      homedir: tempDir(),
      isTerminal: true,
      credentialStore: noStore,
    });
    expect(code).toBe(0);
    const lines = stdout.split('\n');
    for (const head of ['goal ', 'agent ']) {
      const at = lines.findIndex((line) => line.startsWith(head));
      expect(at, stdout).toBeGreaterThan(-1);
      const rows = lines.slice(at, lines.indexOf('', at));
      for (const line of rows) expect(line.length, line).toBeLessThanOrEqual(80);
    }
    expect(stdout).toContain('accessibility-and-');
  });
});
