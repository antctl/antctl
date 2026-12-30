// P30 point 1 (docs/plans/P30-r09-fixes.md): where a finished result is. A finished git task ends
// `wait` and `task` with the next line (FR-12.35); a result file whose copy of the folder is removed
// is shown from its branch, never as "gone" (FR-12.35); `outputs <task> <file>` prints it from the
// commit (FR-12.34); `status` says what is done since you last looked and writes nothing (FR-12.33).
// Runs are made straight in the ledger and the work is a branch in a scratch repository; no model.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger/ledger.js';
import { finishedGit, finishedIn, git, ledgerEnd, withGit } from './p30-helpers.js';

describe('the next line of a finished task (FR-12.35, P30 point 1)', () => {
  it('wait and task say how to merge it on the card, `task` ends with the next line, and "gone" is nowhere', async () => {
    const f = await finishedGit();
    for (const argv of [
      ['wait', f.short],
      ['task', f.short],
    ]) {
      const result = await withGit(f.home, argv);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `yours?    not in your folder yet: antctl merge ${f.short}\n`,
      );
      if (argv[0] === 'task') {
        const last = result.stdout.trimEnd().split('\n').at(-1);
        expect(last).toBe(`  next: antctl diff ${f.short} · antctl merge ${f.short}`);
      }
      expect(result.stdout.toLowerCase()).not.toContain('gone');
    }
    for (const argv of [['outputs', f.short], ['status'], ['inbox'], ['wait', f.short, '--json']]) {
      const result = await withGit(f.home, argv);
      expect(`${result.stdout}${result.stderr}`.toLowerCase(), argv.join(' ')).not.toMatch(
        /\bgone\b/,
      );
    }
  });

  it('a merged task ends with no next line, in text and in --json (FR-12.35)', async () => {
    const f = await finishedGit();
    expect((await withGit(f.home, ['merge', f.short])).code).toBe(0);
    for (const argv of [
      ['wait', f.short],
      ['task', f.short],
    ]) {
      const text = (await withGit(f.home, argv)).stdout;
      expect(text).not.toMatch(/^\s*next:/m);
      expect(text).toMatch(/^yours\? {4}merged into your folder$/m);
      expect(text).toContain(`undo      antctl undo ${f.short}\n`);
    }
    const json = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as {
      next: string;
    };
    expect(json.next).toBe('');
  });

  it('the next line is the one --json gives too, with the short id (FR-12.35)', async () => {
    const f = await finishedGit();
    const json = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as {
      next: string;
      id: string;
      shortId: string;
    };
    expect(json.shortId).toBe(f.short);
    expect(json.id).toBe(f.task);
    expect(json.next).toBe(`antctl diff ${f.short} · antctl merge ${f.short}`);
  });

  it('nothing merges by itself: the folder is unchanged after wait and task (FR-12.35)', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    await withGit(f.home, ['wait', f.short]);
    await withGit(f.home, ['task', f.short]);
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('old\n');
    expect(git(f.repo, ['rev-parse', f.main])).not.toBe(f.sha);
  });
});

describe('a result file whose copy of the folder is removed (FR-12.35, FR-12.34, P30 point 1)', () => {
  it('shows "(on branch <b>, not in your folder yet)" in task and wait (FR-12.35)', async () => {
    const f = await finishedGit();
    expect(existsSync(path.join(f.home, 'work', 'shop', 't', f.short))).toBe(false);
    for (const argv of [
      ['task', f.short],
      ['wait', f.short],
    ]) {
      const text = (await withGit(f.home, argv)).stdout;
      expect(text).toContain(`file SUMMARY.md (on branch ${f.branch}, not in your folder yet)`);
    }
  });

  it('wait --json names the file, where it is and the command that reads it (FR-12.35)', async () => {
    const f = await finishedGit();
    const json = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as {
      outputs: { name: string; where: string; next: string }[];
    };
    expect(json.outputs[0]).toEqual({
      name: 'SUMMARY.md',
      where: `on branch ${f.branch}, not in your folder yet`,
      next: `antctl outputs ${f.short} SUMMARY.md`,
    });
  });

  it('outputs <task> gives the file line with the command that prints it (FR-12.34)', async () => {
    const f = await finishedGit();
    const text = (await withGit(f.home, ['outputs', f.short])).stdout;
    expect(text).toContain(
      `its copy was removed; \`antctl outputs ${f.short} SUMMARY.md\` prints it`,
    );
  });

  it('outputs <task> <file> prints the file from the commit and changes nothing in your folder (FR-12.34)', async () => {
    const f = await finishedGit({ content: 'result line one\nresult line two\n' });
    const result = await withGit(f.home, ['outputs', f.short, 'SUMMARY.md']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe('result line one\nresult line two\n');
    expect(existsSync(path.join(f.repo, 'SUMMARY.md'))).toBe(false);
    expect(git(f.repo, ['status', '--porcelain'])).toBe('');
    expect(git(f.repo, ['rev-parse', 'HEAD'])).not.toBe(f.sha);
  });

  it('outputs <task> <file> --json gives the text with the commit it was read from (FR-12.34)', async () => {
    const f = await finishedGit({ content: 'hello\n' });
    const json = JSON.parse(
      (await withGit(f.home, ['outputs', f.short, 'SUMMARY.md', '--json'])).stdout,
    ) as { task: string; file: string; commit: string; text: string };
    expect(json).toMatchObject({
      task: f.task,
      file: 'SUMMARY.md',
      commit: f.sha,
      text: 'hello\n',
    });
  });

  it('reads a file with a ./ spelling (FR-12.34)', async () => {
    const f = await finishedGit({ file: 'a.txt' });
    const second = await finishedIn(f.home, f.repo, f.main, {
      file: 'notes.md',
      content: 'in the root\n',
      title: 'second job',
    });
    expect((await withGit(f.home, ['outputs', second.short, './notes.md'])).stdout).toBe(
      'in the root\n',
    );
  });

  it('refuses a file the task did not produce, with exit 1 and the way to list what it made (FR-12.34)', async () => {
    const f = await finishedGit();
    const result = await withGit(f.home, ['outputs', f.short, 'nope.md']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(`nope.md isn't in the commit task ${f.short} saved`);
    expect(result.stderr).toContain(`antctl outputs ${f.short}`);
  });

  // FR-12.34's second criterion: "a file the task didn't produce is refused with the names of the
  // ones it did". The refusal points at `outputs <task>` but doesn't name SUMMARY.md itself.
  it('refuses a file the task did not produce, naming the ones it did (FR-12.34)', async () => {
    const f = await finishedGit();
    const result = await withGit(f.home, ['outputs', f.short, 'nope.md']);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('SUMMARY.md');
  });

  it('reads a file from one task: a goal is refused (FR-12.34)', async () => {
    const f = await finishedGit();
    const full = JSON.parse(
      (await withGit(f.home, ['wait', f.short, '--json', '--full'])).stdout,
    ) as {
      goal: string;
    };
    const asGoal = await withGit(f.home, ['outputs', full.goal.slice(-8), 'SUMMARY.md']);
    expect(asGoal.code).not.toBe(0);
    expect(asGoal.stderr).toContain('a file is read from one task: give a task, not a goal');
  });
});

describe('status opens with "since you last looked" (FR-12.33, P30 point 1)', () => {
  it('lists both finished jobs, the unmerged one with its merge command, their tokens, and nothing waiting', async () => {
    const f = await finishedGit({ title: 'first job', cost: 0.42, file: 'a.txt' });
    const second = await finishedIn(f.home, f.repo, f.main, {
      title: 'second job',
      cost: 0.1,
      file: 'b.txt',
    });
    expect((await withGit(f.home, ['merge', f.short])).code).toBe(0);
    const text = (await withGit(f.home, ['status'])).stdout;
    // The heading counts both and says what that work used.
    expect(text).toMatch(/^done since you last looked \(2\) +2\.6k tokens$/m);
    expect(text).toMatch(
      new RegExp(
        `^  ${second.short}  second job +not in your folder: antctl merge ${second.short}$`,
        'm',
      ),
    );
    // The merged one is counted, not named, and offers no merge command.
    expect(text).toContain('  1 more, nothing to do: `antctl tree` lists them');
    expect(text).not.toContain('first job');
    expect(text).not.toContain(`antctl merge ${f.short}`);
    // Nothing waits for you.
    expect(text).not.toMatch(/waits for you/);
    expect(text).not.toMatch(/^to decide/m);
    const json = JSON.parse((await withGit(f.home, ['status', '--json'])).stdout) as {
      needsYou: number;
    };
    expect(json.needsYou).toBe(0);
  });

  it('two finished unmerged jobs are both listed with their own commands, and nothing waits for you', async () => {
    const f = await finishedGit({ title: 'job one', file: 'a.txt' });
    const second = await finishedIn(f.home, f.repo, f.main, { title: 'job two', file: 'b.txt' });
    const text = (await withGit(f.home, ['status'])).stdout;
    expect(text).toContain(`antctl merge ${f.short}`);
    expect(text).toContain(`antctl merge ${second.short}`);
    expect(text).toMatch(/^done since you last looked \(2\)/m);
    expect(text).not.toMatch(/waits for you/);
  });

  it('writes nothing: the ledger is unchanged by status, and a second status says the same (FR-12.33)', async () => {
    const f = await finishedGit({ cost: 0.42 });
    const before = await ledgerEnd(f.home);
    const first = await withGit(f.home, ['status']);
    const again = await withGit(f.home, ['status']);
    const json = await withGit(f.home, ['status', '--json']);
    expect(first.code, first.stderr).toBe(0);
    expect(json.code).toBe(0);
    expect(await ledgerEnd(f.home)).toBe(before);
    // The job stays "since you last looked": status never writes the last-looked mark.
    expect(first.stdout).toMatch(/^done since you last looked \(1\)/m);
    expect(again.stdout).toBe(first.stdout);
  });

  it('stays read-only and fast: it never walks the daemon holder (holderAlive), in text or --json (FR-12.33)', async () => {
    const f = await finishedGit({ cost: 0.42 });
    const spy = vi.spyOn(Ledger.prototype, 'holderAlive');
    try {
      expect((await withGit(f.home, ['status'])).code).toBe(0);
      expect((await withGit(f.home, ['status', '--json'])).code).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('counts a merged job as done with nothing to do (FR-12.33)', async () => {
    const f = await finishedGit();
    expect((await withGit(f.home, ['merge', f.short])).code).toBe(0);
    const text = (await withGit(f.home, ['status'])).stdout;
    expect(text).toMatch(/^done since you last looked \(1\)/m);
    expect(text).toContain('  nothing to do about them: `antctl tree` lists them');
    expect(text).not.toContain(`antctl merge ${f.short}`);
  });

  it('shows a merge that was undone as undone, with the command that applies it again (FR-12.33, FR-06.24)', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    await withGit(f.home, ['merge', f.short]);
    await withGit(f.home, ['merge', '--undo', f.short]);
    const text = (await withGit(f.home, ['status'])).stdout;
    expect(text).toMatch(
      new RegExp(`^  ${f.short}  .+ +merge undone: antctl merge ${f.short}$`, 'm'),
    );
  });

  // One task's cost reads the same everywhere (P38 point 9: tokens).
  it('words a task cost the way task and wait do: in tokens (FR-12.33, FR-13.23)', async () => {
    const f = await finishedGit({ cost: 0.0125 });
    const task = (await withGit(f.home, ['task', f.short])).stdout;
    expect(task).toContain('1.3k tokens');
    const status = (await withGit(f.home, ['status'])).stdout;
    expect(status).toContain('1.3k tokens');
  });
});
