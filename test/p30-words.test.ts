// P30 point 3 (docs/plans/P30-r09-fixes.md): plain words and one id. `status`, `assign`, `wait`,
// `task` and `inbox` use none of the R09 internal words outside their detail flags (FR-15.33); a task
// shows its short id on every screen and the long one only in `--json`, as `id` beside `shortId`
// (FR-15.33); `assign` says finished sentences and ends with the next command (FR-09.34); its help
// names the choices and a clashing job is refused plainly (FR-09.36); a person's limits show values.
import { describe, expect, it } from 'vitest';
import { fleet, ok } from './goal-helpers.js';
import { finishedGit, usedWords, withGit } from './p30-helpers.js';

const LONG_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/;

/** `argv`'s whole text, stdout and stderr, which must exit 0. */
async function said(home: string, argv: string[]): Promise<string> {
  const result = await withGit(home, argv);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return `${result.stdout}\n${result.stderr}`;
}

describe('everyday output uses plain words (FR-15.33, P30 point 3)', () => {
  it('assign, in all three forms and with a project, uses none of the R09 words', async () => {
    const f = await finishedGit();
    for (const argv of [
      ['assign', 'sum up the notes in SUMMARY.md'],
      ['assign', 'ana', '--task', 'fix the login bug', '--project', 'shop'],
      ['assign', '--bare', '--lane', 'claude-code/haiku', '--task', 'list the TODOs'],
      ['assign', 'ana', '--task', 'with a goal', '--done-when', 'the tests pass'],
    ]) {
      expect(usedWords(await said(f.home, argv)), argv.join(' ')).toEqual([]);
    }
  });

  it('wait and task for a finished job, status, and inbox use none of them', async () => {
    const f = await finishedGit({ cost: 0.42 });
    for (const argv of [
      ['wait', f.short],
      ['task', f.short],
      ['status'],
      ['inbox'],
      ['inbox', '--json'],
    ]) {
      expect(usedWords(await said(f.home, argv)), argv.join(' ')).toEqual([]);
    }
  });

  it('a person with limits and an idle fleet read in plain words too', async () => {
    const home = await fleet(['ana']);
    await ok(home, [
      'create',
      'person',
      'cy',
      '--lane',
      'claude-code/haiku',
      '--limit',
      'max_effort=low',
    ]);
    expect(usedWords(await said(home, ['status']))).toEqual([]);
  });

  // The list is for everyday output only: the detail flags may use the words, so the check is
  // meaningful (the words exist in the app, and `--lanes` is where they live).
  it('the detail flag --lanes still uses the words everyday output leaves out', async () => {
    const f = await finishedGit();
    expect(usedWords(await said(f.home, ['status', '--lanes'])).length).toBeGreaterThan(0);
  });

  it('commands in hints stay as typed: `antctl merge <short>` runs as printed (FR-15.33)', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    const next = (await said(f.home, ['task', f.short])).match(/^ {2}next: (.+)$/m)![1]!;
    const merge = next.split(' · ').find((one) => one.startsWith('antctl merge'))!;
    expect(merge).toBe(`antctl merge ${f.short}`);
    expect((await withGit(f.home, merge.split(' ').slice(1))).code).toBe(0);
  });
});

describe('one id: the short one on screens, id and shortId in --json (FR-15.33, P30 point 3)', () => {
  it('no screen shows a task’s long id', async () => {
    const f = await finishedGit({ cost: 0.1 });
    for (const argv of [
      ['wait', f.short],
      ['task', f.short],
      ['status'],
      ['inbox'],
      ['assign', 'ana', '--task', 'one more', '--project', 'shop'],
      ['assign', 'a job in plain words'],
    ]) {
      // A folder's path is a real path, so a scratch folder named by the id may carry it: prose only.
      const text = (await said(f.home, argv)).replace(
        /[A-Za-z]:\\[^\s)]*|(?<=^|\s)\/[^\s)]*/gm,
        '',
      );
      expect(text, argv.join(' ')).not.toMatch(LONG_ID);
      expect(text, argv.join(' ')).not.toContain(f.task);
    }
  });

  it('assign --json and wait --json give id (long) beside shortId (its last 8 characters)', async () => {
    const f = await finishedGit();
    const assigned = JSON.parse(
      (await withGit(f.home, ['assign', 'ana', '--task', 'again', '--json'])).stdout,
    ) as { id: string; shortId: string };
    expect(assigned.id).toMatch(LONG_ID);
    expect(assigned.shortId).toBe(assigned.id.slice(-8));
    const waited = JSON.parse((await withGit(f.home, ['wait', f.short, '--json'])).stdout) as {
      id: string;
      shortId: string;
    };
    expect(waited).toMatchObject({ id: f.task, shortId: f.short });
  });

  it('two jobs of the same text show apart in status, by their ids and when they were given', async () => {
    const home = await fleet(['ana']);
    const first = await said(home, ['assign', 'ana', '--task', 'tidy the notes']);
    const second = await said(home, ['assign', 'ana', '--task', 'tidy the notes']);
    const shorts = [first, second].map((text) => /^task ([0-9a-f]{8}):/m.exec(text)![1]!);
    expect(shorts[0]).not.toBe(shorts[1]);
    const tasks = [...`${first}\n${second}`.matchAll(/^task ([0-9a-f]{8}):/gm)].map(
      (one) => one[1]!,
    );
    // Plain status shows each job on its own row, by its id.
    const now = await said(home, ['status']);
    for (const task of tasks) {
      expect(now).toMatch(new RegExp(`^  ${task}  ana: tidy the notes +queued$`, 'm'));
    }
    // The goals, with when each was given, are behind --all.
    const all = await said(home, ['status', '--all']);
    const rows = all
      .slice(all.search(/^goal /m))
      .split('\n')
      .filter((line) => /tidy the notes/.test(line));
    expect(rows).toHaveLength(2);
    // Each row starts with its own id and has the time it was given.
    const ids = rows.map((row) => row.split(/\s+/)[0]);
    expect(new Set(ids).size).toBe(2);
    for (const row of rows) expect(row).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?!Z)/);
    const listing = await said(home, ['status', '--state', 'queued']);
    for (const short of shorts) expect(listing).toContain(short);
  });
});

describe('assign says finished sentences (FR-09.34, P30 point 3)', () => {
  it('with no --done-when: "done when the agent reports it’s done", no "project project", and a next line', async () => {
    const f = await finishedGit();
    const result = await withGit(f.home, [
      'assign',
      'ana',
      '--task',
      'tidy the notes',
      '--project',
      'shop',
    ]);
    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split('\n');
    const short = /^task ([0-9a-f]{8}): queued$/.exec(lines[0]!)![1]!;
    expect(result.stdout).toContain("done when the agent reports it's done");
    expect(result.stdout).toContain('a one-time job in your project "shop"');
    expect(result.stdout).not.toMatch(/project project/i);
    expect(lines.at(-1)).toBe(`next: antctl wait ${short}`);
    // Every sentence is finished: no line ends in a colon, a comma or a dangling "and".
    for (const line of lines) expect(line).not.toMatch(/[:,]$|\b(and|or|the|a)$/);
  });

  it('with --done-when it says what was asked, and a job outside any project says so once', async () => {
    const f = await finishedGit();
    const given = await withGit(f.home, [
      'assign',
      'ana',
      '--task',
      'check it',
      '--done-when',
      'the tests pass',
    ]);
    expect(given.stdout).toContain('done when the tests pass');
    expect(given.stdout).not.toContain("reports it's done");
    expect(given.stdout).not.toMatch(/project project/i);
    const plain = await withGit(f.home, ['assign', 'write a haiku']);
    expect(plain.stdout).toContain('a one-time job outside any project');
    expect(plain.stdout.trimEnd().split('\n').at(-1)).toMatch(/^next: antctl wait [0-9a-f]{8}$/);
  });
});

describe('help and refusals that name the choices (FR-09.36, P30 point 3)', () => {
  it('assign --help has four examples (plain text, a person, a process, a model) and the models’ names', async () => {
    const home = await fleet(['ana']);
    const help = (await withGit(home, ['assign', '--help'])).stdout;
    const examples = help
      .slice(help.indexOf('Examples:'))
      .split('\n')
      .filter((line) => /^ {2}antctl assign /.test(line));
    expect(examples).toHaveLength(4);
    expect(examples[0]).toMatch(/assign "[^"]+"\s+a job in plain words/);
    expect(examples[1]).toMatch(/assign ana --task /);
    expect(examples[2]).toMatch(/assign [a-z-]+ --task /);
    expect(examples[3]).toMatch(/--bare --lane claude-code\/haiku --task /);
    expect(help).toContain('claude-code/haiku');
    expect(help).toContain('claude-code/sonnet');
    expect(help).toContain('claude-code/opus');
  });

  it('a positional job with --task is refused plainly, not read as a person', async () => {
    const home = await fleet(['ana']);
    const result = await withGit(home, ['assign', 'summarise the notes', '--task', 'x']);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain("can't be used together");
    expect(result.stderr).not.toMatch(/no person|unknown person/i);
    const status = (await withGit(home, ['status', '--json'])).stdout;
    expect((JSON.parse(status) as { counts: { goals: number } }).counts.goals).toBe(0);
  });

  it('an unknown ability names the valid ones, and create person --help lists them', async () => {
    const home = await fleet(['ana']);
    const refused = await withGit(home, [
      'create',
      'person',
      'zed',
      '--lane',
      'claude-code/haiku',
      '--ability',
      'coding',
    ]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('there\'s no ability "coding"');
    const help = (await withGit(home, ['create', 'person', '--help'])).stdout.replace(/\s+/g, ' ');
    for (const name of ['worktrees', 'web-search', 'tests-and-checks', 'pull-requests']) {
      expect(refused.stderr, name).toContain(name);
      expect(help, name).toContain(name);
    }
  });

  it('a person’s limits show their values: max_effort=low', async () => {
    const home = await fleet(['ana']);
    await ok(home, [
      'create',
      'person',
      'cy',
      '--lane',
      'claude-code/haiku',
      '--limit',
      'max_effort=low',
    ]);
    const text = await said(home, ['status', '--all']);
    expect(text).toMatch(/^cy\s+person\s+ready\s+you\s+claude-code\/haiku\s+max_effort=low$/m);
    expect(text).toMatch(/^ana\s+person\s+ready\s+you\s+claude-code\/haiku\s+-$/m);
  });
});

describe('the lines a live copy of the folder adds use plain words too (FR-15.33)', () => {
  // `finishedGit`'s copy of the folder is removed, so `wait` never printed the line for work found
  // in a copy that's still there: it said "handed in:" unseen. Checked on the line itself.
  it('a found output and a refused file read say nothing from the list', async () => {
    const f = await finishedGit();
    const { resultLines } = await import('../src/cli/task-result.js');
    const result = JSON.parse(
      (await withGit(f.home, ['task', f.short, '--json'])).stdout,
    ) as Parameters<typeof resultLines>[0];
    const live = {
      ...result,
      outputs: [
        ...result.outputs,
        {
          ...result.outputs[0]!,
          type: 'commit',
          value: 'abc',
          found: true as const,
          state: 'here' as const,
          where: '/x',
        },
      ],
    };
    const lines = resultLines(live as Parameters<typeof resultLines>[0]).join('\n');
    expect(lines).toContain('made: commit');
    expect(usedWords(lines)).toEqual([]);
    const refused = await withGit(f.home, ['outputs', f.short, 'nope.md']);
    expect(usedWords(refused.stderr)).toEqual([]);
  });
});
