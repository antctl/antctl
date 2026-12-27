// A command of several lines passes only when every line works: how the lines are told apart, on
// each platform's shell (pure), and a real run on this one.
import { describe, expect, it } from 'vitest';
import { runCheckCommand } from '../src/runs/command.js';
import { splitCommand, type Split } from '../src/runs/script-lines.js';
import { envWith, tempDir, TIMEOUT_SCALE } from './helpers.js';

const unitsOf = (split: Split) => {
  expect(split.kind).toBe('units');
  return (split as Extract<Split, { kind: 'units' }>).units.map((one) => [
    one.first,
    one.last,
    one.check,
  ]);
};

describe('the lines of a command', () => {
  it('leaves one command, with its comments, as written', () => {
    expect(splitCommand('npm test', true)).toEqual({ kind: 'one' });
    expect(splitCommand('rem the tests\r\nnpm test\r\n', true)).toEqual({ kind: 'one' });
    expect(splitCommand('# the tests\nnpm test\n', false)).toEqual({ kind: 'one' });
  });

  it('checks each line on Windows, a block as one', () => {
    const split = splitCommand(
      'npm run lint\nif exist a.txt (\n  npm run a\n)\nnpm test ^\n  --silent',
      true,
    );
    expect(unitsOf(split)).toEqual([
      [1, 1, 'any'],
      [2, 4, 'any'],
      [5, 6, 'any'],
    ]);
    // A line that handles its own failure is left to; one that exits on it stops there.
    expect(unitsOf(splitCommand('npm run a || echo no\nnpm test', true))[0]).toEqual([
      1,
      1,
      'none',
    ]);
    expect(unitsOf(splitCommand('npm run a || exit /b 1\nnpm test', true))[0]).toEqual([
      1,
      1,
      'any',
    ]);
    expect(unitsOf(splitCommand('npm run a\nif errorlevel 1 exit /b 1', true))[0]).toEqual([
      1,
      1,
      'negative',
    ]);
  });

  it('runs what it can’t tell apart on Windows as written, and says why', () => {
    for (const command of [
      'goto end\necho a\n:end',
      'setlocal\necho a',
      'echo a (\necho b',
      'if exist a exit /b 0\nnpm test',
    ]) {
      expect(splitCommand(command, true).kind, command).toBe('whole');
    }
  });

  it('checks each line in sh, and leaves blocks to `set -e`', () => {
    expect(unitsOf(splitCommand('make a && make b\n[ -d x ] && echo x\nmake test', false))).toEqual(
      [
        [1, 1, 'any'],
        [2, 2, 'none'],
        [3, 3, 'any'],
      ],
    );
    for (const command of ['if true; then\n  make\nfi', 'make \\\n  test\necho', 'make\necho $?']) {
      expect(splitCommand(command, false).kind, command).toBe('whole');
    }
  });

  it(
    'stops at the first line that fails and names it, for real',
    async () => {
      const node = `"${process.execPath}"`;
      const command = [
        `${node} -e "console.log('one')"`,
        `${node} -e "process.exit(3)"`,
        `${node} -e "console.log('three')"`,
      ].join('\n');
      const ran = await runCheckCommand(command, {
        cwd: tempDir(),
        env: envWith({}) as Record<string, string>,
        signal: new AbortController().signal,
        timeoutMs: 30_000 * TIMEOUT_SCALE,
      });
      expect(ran.code, ran.output).toBe(3);
      expect(ran.output).toContain('one');
      expect(ran.output).not.toContain('three');
      expect(ran.failedLine).toBe(`line 2 of 3 failed (exit 3): ${command.split('\n')[1]}`);
    },
    60_000 * TIMEOUT_SCALE,
  );
});
