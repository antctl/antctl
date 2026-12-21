// P18 phase 2 (R06 B3, B5, M5): `antctl diff <task>` and `antctl merge --undo <task>` (FR-06.22),
// `antctl history --run` listing committed files of git worktree runs (FR-12.30), and clear project-limit errors.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordReport } from '../src/runs/runner.js';
import { addGoal, assign, fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli } from './work-helpers.js';

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeGitProject(): string {
  const dir = path.join(tempDir(), 'shop');
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q']);
  gitIn(dir, ['config', 'user.name', 'Test']);
  gitIn(dir, ['config', 'user.email', 'test@example.com']);
  gitIn(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(path.join(dir, 'price.js'), 'console.log(5.085);\n');
  gitIn(dir, ['add', '.']);
  gitIn(dir, ['commit', '-qm', 'init']);
  return dir;
}

describe('P18 phase 2: diff, merge --undo, git history --run and project limits (FR-06.22, FR-12.30, FR-17.31)', () => {
  it('shows diff, lists git files in history --run, opens from commit, and reverts a local merge', async () => {
    const home = await fleet(['ana']);
    const repo = makeGitProject();
    await ok(home, ['project', 'add', 'shop', repo]);
    const mainBranch = gitIn(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const goal = await addGoal(home, ['Fix rounding', '--project', 'shop']);
    const taskId = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'Fix price.js',
      '--done-when',
      'node price.js prints 5.09',
    ]);

    // Commit a change on a task branch, then switch back to main (simulating a removed worktree).
    const branch = `antctl/ana/${taskId.slice(-8)}`;
    gitIn(repo, ['checkout', '-qb', branch]);
    writeFileSync(path.join(repo, 'price.js'), 'console.log((5.085).toFixed(2));\n');
    gitIn(repo, ['add', 'price.js']);
    gitIn(repo, ['commit', '-qm', 'Fix rounding']);
    const sha = gitIn(repo, ['rev-parse', 'HEAD']);
    gitIn(repo, ['checkout', '-q', mainBranch]);

    let runId = '';
    await withCore(home, async (ledger) => {
      const run = await ledger.startRun({
        task: taskId,
        lane: 'claude-code/haiku',
        kind: 'task',
        agent: 'person:ana',
        why: 'test',
        effort: 'low',
      });
      runId = run.id;
      await recordReport(
        ledger,
        { run: run.id, task: taskId, runKind: 'task', turn: 1, agent: 'person:ana' },
        {
          status: 'done',
          summary: 'Fixed price.js',
          outputs: [{ type: 'commit', value: `${branch} ${sha}` }],
          unsure: 'none',
          next: 'none',
        },
        'command',
      );
      await ledger.endRun(run.id, { reason: 'report', task: 'done' });
    });

    // 1. `antctl diff <task>` shows the unified diff even with no worktree on disk (FR-06.22).
    const diffRes = await cli(home, ['diff', taskId.slice(-8)], process.env);
    expect(diffRes.code, diffRes.stderr).toBe(0);
    expect(diffRes.stdout).toContain('price.js');
    expect(diffRes.stdout).toContain('toFixed(2)');

    const diffJson = await cli(home, ['diff', taskId.slice(-8), '--json'], process.env);
    expect(diffJson.code, diffJson.stderr).toBe(0);
    const parsedDiff = JSON.parse(diffJson.stdout) as { commit: string; files: { path: string }[] };
    expect(parsedDiff.commit).toBe(sha);
    expect(parsedDiff.files[0]?.path).toBe('price.js');

    // 2. `antctl history --run <run>` lists the committed files instead of "changed no file" (FR-12.30).
    const histRes = await cli(home, ['history', '--run', runId.slice(-8)], process.env);
    expect(histRes.code, histRes.stderr).toBe(0);
    expect(histRes.stdout).toContain('price.js');
    expect(histRes.stdout).toContain('diff');

    // 3. Merge, verify working tree updated, then `antctl merge --undo` reverts cleanly (FR-06.22).
    const merged = await cli(home, ['merge', taskId.slice(-8)], process.env);
    expect(merged.code, merged.stderr).toBe(0);
    expect(readFileSync(path.join(repo, 'price.js'), 'utf8')).toContain('toFixed(2)');

    const undone = await cli(home, ['merge', '--undo', taskId.slice(-8)], process.env);
    expect(undone.code, undone.stderr).toBe(0);
    expect(undone.stdout).toMatch(/undid merge/);
    expect(existsSync(path.join(repo, 'price.js'))).toBe(true);
    expect(readFileSync(path.join(repo, 'price.js'), 'utf8')).toBe('console.log(5.085);\n');
  });

  it('gives a clear project-limit error when setting an agent limit key on a project (R06 B5)', async () => {
    const home = await fleet(['ana']);
    const dir = tempDir();
    await ok(home, ['project', 'add', 'tiny-shop', dir]);
    const res = await cli(home, ['limit', 'set', 'tiny-shop', 'max_depth', '2']);
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(
      /project "tiny-shop" takes project limits \(budget, allowed_vendors\), not "max_depth"/,
    );
    expect(res.stderr).not.toMatch(/no person or process named/);
  });
});
