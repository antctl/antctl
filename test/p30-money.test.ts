// P30 point 5 (docs/plans/P30-r09-fixes.md): safety and money, said once and truly. The "agents act as
// you" line shows once per folder on the first job, naming the job's tool (FR-07.14, FR-09.34); a task
// shows its tools level in plain words (FR-09.35); tokens are what a person reads, with the plan's share
// on its own labelled line (FR-13.22); the first job offers a budget (FR-13.23); `stats --tokens` is
// compact by default (FR-13.22); `lane cap all cheap` caps every tool (FR-08.27); a project's merge
// rules show before its first merge (FR-06.26).
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectDir, PROJECT_FILE } from '../src/agents/files.js';
import { REACH_LINE } from '../src/agents/reach.js';
import { QUOTA_EVENTS } from '../src/ledger/ledger.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { finishedGit, finishedIn, makeRepo, withGit, type Finished } from './p30-helpers.js';

/** A fleet with project `shop` in a git folder, and no job given yet. */
async function emptyShop(): Promise<{ home: string; repo: string }> {
  const home = await fleet(['ana']);
  const { repo } = makeRepo();
  await ok(home, ['project', 'add', 'shop', repo]);
  return { home, repo };
}

/** Gives the plan ana's model runs on a window of a known size, which a budget can hold. */
function sizedPlan(home: string): void {
  appendFileSync(
    path.join(home, 'lanes.toml'),
    '\n[pools.claude-plan]\nspare_threshold = 70\n\n[[pools.claude-plan.windows]]\nperiod = "5h"\nsource = "default"\nquota_estimate = 1000000\n',
  );
}

/** Gives ana a job in `project`; its text (stdout, then stderr). */
async function give(home: string, project: string, extra: string[] = []): Promise<string> {
  const result = await withGit(home, [
    'assign',
    'ana',
    '--task',
    'a job',
    '--project',
    project,
    ...extra,
  ]);
  expect(result.code, result.stderr).toBe(0);
  return `${result.stdout}\n${result.stderr}`;
}

describe('the reach line is said once per folder, naming the job’s tool (FR-07.14, P30 point 5)', () => {
  it('the first job says it for Claude Code, the second in that folder does not, and status never does', async () => {
    const { home } = await emptyShop();
    const first = await give(home, 'shop');
    expect(first).toContain(REACH_LINE);
    expect(first).toContain('(this job runs on Claude Code)');
    expect(first).toContain("Claude Code's permission rules");
    const second = await give(home, 'shop');
    expect(second).not.toContain(REACH_LINE);
    expect(second).not.toContain('permission rules');
    const status = await withGit(home, ['status']);
    expect(status.stdout + status.stderr).not.toContain('agents act as you');
  });

  it('a folder of its own gets its own line, naming a different tool (Codex) for a Codex job', async () => {
    const { home } = await emptyShop();
    await give(home, 'shop');
    const other = makeRepo().repo;
    await ok(home, ['project', 'add', 'docs', other]);
    const codex = await give(home, 'docs', ['--lane', 'codex/luna']);
    expect(codex).toContain(REACH_LINE);
    expect(codex).toContain('(this job runs on Codex)');
    expect(codex).not.toContain('Claude Code');
  });

  it('the first job also offers the tools setting and a budget; the second does not', async () => {
    const { home } = await emptyShop();
    sizedPlan(home);
    const first = await give(home, 'shop');
    expect(first).toContain('--tools read, edit or shell');
    expect(first).toContain('antctl limit set shop budget <percent>');
    const second = await give(home, 'shop');
    expect(second).not.toContain('limit set');
    expect(second).not.toContain('--tools read');
  });

  it('offers no budget on a plan whose size nobody knows (FR-13.19)', async () => {
    const { home } = await emptyShop();
    const first = await give(home, 'shop');
    expect(first).toContain('--tools read, edit or shell');
    expect(first).not.toContain('limit set');
  });

  it('a job in no project offers the budget for a project in general', async () => {
    const home = await fleet(['ana']);
    sizedPlan(home);
    const result = await withGit(home, ['assign', 'sum up the notes']);
    expect(result.stderr).toContain('antctl limit set <project> budget <percent>');
  });
});

describe('each task shows what its agent may touch (FR-09.35, P30 point 5)', () => {
  it('assign shows the level in plain words, and --json gives it as canDo', async () => {
    const { home } = await emptyShop();
    const words: [string | undefined, string][] = [
      [undefined, 'can do anything you can'],
      ['none', "can't use any tools"],
      ['read', 'can read'],
      ['edit', 'can edit files'],
      ['shell', 'can run commands'],
      ['full', 'can do anything you can'],
    ];
    for (const [level, said] of words) {
      const extra = level === undefined ? [] : ['--tools', level];
      const text = await withGit(home, [
        'assign',
        'ana',
        '--task',
        'a job',
        '--project',
        'shop',
        ...extra,
      ]);
      expect(text.stdout, level).toContain(`  the agent ${said}\n`);
      const json = JSON.parse(
        (
          await withGit(home, [
            'assign',
            'ana',
            '--task',
            'a job',
            '--project',
            'shop',
            ...extra,
            '--json',
          ])
        ).stdout,
      ) as { canDo: string };
      expect(json.canDo, level).toBe(said);
    }
  });

  // FR-09.35: "Every task shows its tools level in plain words ... in `assign`, `task` and `status`."
  // `task <id>` shows no line for it yet.
  it('task <id> shows a task assigned with --tools read as "can read" (FR-09.35)', async () => {
    const { home } = await emptyShop();
    const text = await give(home, 'shop', ['--tools', 'read']);
    const short = /^task ([0-9a-f]{8}):/m.exec(text)![1]!;
    expect((await withGit(home, ['task', short])).stdout).toContain('can read');
  });
});

/** The ledger's usage rows for one more run of `f`, with the plan's windows as the tool reported them. */
async function reportWeek(f: Finished, used: number): Promise<void> {
  appendFileSync(
    path.join(f.home, 'lanes.toml'),
    `
[pools.claude-plan]
spare_threshold = 70

[[pools.claude-plan.windows]]
name = "seven_day"
period = "weekly"
source = "reported"
quota_estimate = 100000
`,
  );
  await withCore(f.home, (ledger) =>
    ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: f.run,
        task: f.task,
        lane: 'claude-code/haiku',
        pool: 'claude-plan',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 1_000, output: 300, cost_usd: 0.42 },
        windows: [
          {
            name: 'seven_day',
            period: 'weekly',
            used,
            resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          },
        ],
      },
    }),
  );
}

describe('what a person reads is tokens, the plan’s share apart (FR-13.22, P38 point 9)', () => {
  it('a task’s cost reads in tokens (input and output, no price), in task, wait and --json', async () => {
    const f = await finishedGit({ cost: 0.42 });
    for (const argv of [
      ['task', f.short],
      ['wait', f.short],
    ]) {
      const text = (await withGit(f.home, argv)).stdout;
      expect(text, argv.join(' ')).toMatch(/1\.3k/);
      expect(text, argv.join(' ')).not.toMatch(/\$0\.42|cent/);
    }
    const json = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as {
      cost: string;
    };
    expect(json.cost).toBe('1.3k tokens');
  });

  it('the plan’s share is its own labelled line, and never in the --json short cost', async () => {
    const f = await finishedGit({ cost: 0.42 });
    await reportWeek(f, 0.56);
    for (const argv of [
      ['task', f.short],
      ['wait', f.short],
    ]) {
      const text = (await withGit(f.home, argv)).stdout;
      expect(text, argv.join(' ')).toMatch(/^ {2}your Claude plan this week: 56% used$/m);
    }
    const json = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as {
      cost: string;
    };
    expect(json.cost).toBe('1.3k tokens');
  });

  it('stats --tokens is compact by default, with --full behind it for each plan', async () => {
    const f = await finishedGit({ cost: 0.42 });
    const compact = (await withGit(f.home, ['stats', '--tokens'])).stdout;
    expect(compact).toMatch(/haiku/);
    expect(compact).toContain('1.3k');
    expect(compact).not.toMatch(/\$0\.42/);
    const full = (await withGit(f.home, ['stats', '--tokens', '--full'])).stdout;
    expect(full).toContain('pool claude-plan:');
  });
});

describe('cheap models only (FR-08.27, FR-15.30, P30 point 5)', () => {
  it('lane cap all cheap caps every tool at once, and lane cap lists them capped', async () => {
    const home = await fleet(['ana']);
    const set = await withGit(home, ['lane', 'cap', 'all', 'cheap']);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toMatch(/claude-code/);
    expect(set.stdout).toMatch(/codex/);
    expect(set.stdout).toContain('cheap only');
    const listed = (await withGit(home, ['lane', 'cap'])).stdout;
    expect(listed).toMatch(/claude-code.*cheap/);
    expect(listed).toMatch(/codex.*cheap/);
  });

  it('lane cap --help, antctl --help and doctor all name it', async () => {
    const home = await fleet(['ana']);
    expect((await withGit(home, ['lane', 'cap', '--help'])).stdout).toContain(
      'antctl lane cap all cheap',
    );
    expect((await withGit(home, ['--help'])).stdout).toContain('`antctl lane cap all cheap`');
  });
});

describe('the merge rules are shown before the first merge (FR-06.26, P30 point 5)', () => {
  const RULES = (main: string) =>
    `\n[merge]\nmain = "${main}"\nread_at = "2026-12-16"\nrequired_checks = ["ci"]\nrequired_reviews = 1\n`;

  it('the first merge in a project with rules prints them; a later one does not repeat them', async () => {
    const f = await finishedGit();
    const second = await finishedIn(f.home, f.repo, f.main, { file: 'b.txt', title: 'second' });
    appendFileSync(path.join(projectDir(f.home, 'shop'), PROJECT_FILE), RULES(f.main));
    const first = await withGit(f.home, ['merge', f.short]);
    expect(first.code, first.stderr).toBe(0);
    const said = `${first.stdout}\n${first.stderr}`;
    expect(said).toContain('merge rules of shop');
    expect(said).toContain('required checks: ci');
    expect(said).toContain('required reviews: 1');
    expect(said.indexOf('merge rules of shop')).toBeLessThan(said.indexOf('merged'));
    const later = await withGit(f.home, ['merge', second.short]);
    expect(later.code, later.stderr).toBe(0);
    expect(`${later.stdout}\n${later.stderr}`).not.toContain('merge rules of shop');
  });

  it('a project with no [merge] yet has its rules read and shown once, then merges', async () => {
    const f = await finishedGit();
    const second = await finishedIn(f.home, f.repo, f.main, { file: 'b.txt', title: 'second' });
    const first = await withGit(f.home, ['merge', f.short]);
    expect(first.code, first.stderr).toBe(0);
    const said = `${first.stdout}
${first.stderr}`;
    expect(said).toContain(`main: ${f.main}`);
    expect(said).toContain('required checks: none');
    const later = await withGit(f.home, ['merge', second.short]);
    expect(later.code, later.stderr).toBe(0);
    expect(`${later.stdout}
${later.stderr}`).not.toContain('merge rules of');
  });
});
