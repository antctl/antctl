// P30 point 7 (docs/plans/P30-r09-fixes.md): agents' output. `wait --json` is short by default: the
// task's id and short id, state, summary, outputs (name, where, the next command), cost and next;
// `--full` gives everything (FR-15.29). One spelling per field, camelCase: no snake_case key in
// `assign`, `wait`, `status` or `flow` `--json`, and no field with a snake_case twin (FR-15.29).
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fleet, ok } from './goal-helpers.js';
import { REPO_DIR } from './helpers.js';
import { finishedGit, withGit } from './p30-helpers.js';

interface Short {
  id: string;
  shortId: string;
  state: string;
  summary: string;
  outputs: { name: string; where: string; next: string }[];
  cost: string;
  next: string;
}

/** Every key of every object in `value`, with the path to it. */
function keysOf(value: unknown, at = '$'): { at: string; key: string }[] {
  if (Array.isArray(value)) return value.flatMap((one, index) => keysOf(one, `${at}[${index}]`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, one]) => [
    { at, key },
    ...keysOf(one, `${at}.${key}`),
  ]);
}

const snake = (value: unknown) =>
  keysOf(value)
    .filter(({ key }) => /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(key))
    .map(({ at, key }) => `${at}.${key}`);

describe('wait --json is short by default, --full gives everything (FR-15.29, P30 point 7)', () => {
  it('has the id and shortId, state, summary, outputs (name, where, next), cost and next, and nothing internal', async () => {
    const f = await finishedGit({ cost: 0.42 });
    const result = await withGit(f.home, ['wait', f.short, '--json']);
    expect(result.code, result.stderr).toBe(0);
    const json = JSON.parse(result.stdout) as Short & Record<string, unknown>;
    expect(json).toMatchObject({
      id: f.task,
      shortId: f.short,
      state: 'done',
      summary: 'wrote the summary',
      cost: '1.3k tokens',
      next: `antctl diff ${f.short} · antctl merge ${f.short}`,
    });
    expect(json.outputs[0]).toEqual({
      name: 'SUMMARY.md',
      where: `on branch ${f.branch}, not in your folder yet`,
      next: `antctl outputs ${f.short} SUMMARY.md`,
    });
    for (const internal of [
      'runs',
      'report',
      'laneUsed',
      'commit',
      'workDir',
      'goal',
      'project',
      'owner',
      'assigner',
    ]) {
      expect(Object.keys(json), internal).not.toContain(internal);
    }
  });

  it('--full has the rest: the runs, the report, the outputs as recorded, where the work is', async () => {
    const f = await finishedGit({ cost: 0.42 });
    const short = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as Record<
      string,
      unknown
    >;
    const full = JSON.parse(
      (await withGit(f.home, ['wait', f.short, '--json', '--full'])).stdout,
    ) as Record<string, unknown> & { runs: unknown[]; report: { summary: string } };
    expect(Object.keys(full).length).toBeGreaterThan(Object.keys(short).length);
    for (const key of ['id', 'shortId', 'summary', 'next'])
      expect(full[key], key).toEqual(short[key]);
    expect(full.runs).toHaveLength(1);
    expect(full.report.summary).toBe('wrote the summary');
    for (const key of ['workDir', 'goal', 'project', 'owner', 'where', 'commit']) {
      expect(Object.keys(full), key).toContain(key);
    }
  });

  it('a task with no unmerged work has an empty next, in --json too', async () => {
    const f = await finishedGit();
    expect((await withGit(f.home, ['merge', f.short])).code).toBe(0);
    const json = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as Short;
    expect(json.next).toBe('');
    expect(json.state).toBe('done');
  });
});

describe('one spelling per field: camelCase only (FR-15.29, P30 point 7)', () => {
  it('assign, wait, wait --full, status and status --full have no snake_case key', async () => {
    const f = await finishedGit({ cost: 0.1 });
    const outputs: [string, unknown][] = [];
    for (const argv of [
      ['assign', 'ana', '--task', 'one more', '--project', 'shop', '--json'],
      ['assign', 'a plain job', '--json'],
      ['wait', f.short, '--json'],
      ['wait', f.short, '--json', '--full'],
      ['status', '--json'],
      ['status', '--json', '--full'],
    ]) {
      const result = await withGit(f.home, argv);
      expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
      outputs.push([argv.join(' '), JSON.parse(result.stdout)]);
    }
    for (const [name, json] of outputs) expect(snake(json), name).toEqual([]);
  });

  it('the snake_case twins are gone: daemonRunning stands alone, and no field has a twin spelling', async () => {
    const f = await finishedGit();
    const assigned = JSON.parse(
      (await withGit(f.home, ['assign', 'ana', '--task', 'again', '--json'])).stdout,
    ) as Record<string, unknown>;
    expect(assigned).toHaveProperty('daemonRunning');
    expect(assigned).not.toHaveProperty('daemon_running');
    const status = JSON.parse((await withGit(f.home, ['status', '--json'])).stdout) as Record<
      string,
      unknown
    >;
    expect(status).toHaveProperty('needsYou');
    expect(status).not.toHaveProperty('needs_you');
    for (const json of [assigned, status]) {
      const names = keysOf(json).map(({ key }) => key.replace(/_/g, '').toLowerCase());
      const seen = new Set<string>();
      for (const { at, key } of keysOf(json)) {
        const flat = `${at}:${key.replace(/_/g, '').toLowerCase()}`;
        expect(seen.has(flat), flat).toBe(false);
        seen.add(flat);
      }
      expect(names.length).toBeGreaterThan(0);
    }
  });

  const withFlow = async () => {
    const home = await fleet(['ana']);
    await ok(home, [
      'create',
      'flow',
      'summary',
      '-f',
      path.join(REPO_DIR, 'examples', 'flows', 'summary.toml'),
    ]);
    return home;
  };

  it('flow list has no snake_case key', async () => {
    const result = await withGit(await withFlow(), ['flow', 'list', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(snake(JSON.parse(result.stdout))).toEqual([]);
  });

  // FR-15.29: no snake_case spelling in any --json output; flow start --dry-run --json still has
  // `dry_run` and each step's `on_error`.
  it('flow start --dry-run has no snake_case key (FR-15.29)', async () => {
    const result = await withGit(await withFlow(), [
      'flow',
      'start',
      'summary',
      '--dry-run',
      '--json',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(snake(JSON.parse(result.stdout))).toEqual([]);
  });

  it('a bad id under --json prints only the JSON error, in camelCase', async () => {
    const f = await finishedGit();
    const result = await withGit(f.home, ['wait', 'nonesuch', '--json']);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('');
    const error = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(error).sort()).toEqual(['error', 'exit', 'fix', 'message']);
  });
});
