// P06 phase 3: `assign` and briefs (FR-09.06–FR-09.08, FR-09.17, FR-09.20, FR-10.01–FR-10.06;
// P06 points 0.4, 0.5 and 0.7): briefs written from the editable template and a project's parts,
// assignments by you, a person and a bare lane with the checks at once, loops refused, and moves.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectDir } from '../src/agents/files.js';
import { OUTPUTS_LINE, renderBrief } from '../src/briefs/render.js';
import { parseTemplate, sections } from '../src/briefs/template.js';
import { runDoctor } from '../src/doctor/doctor.js';
import { EXIT } from '../src/errors.js';
import { CALL_EVENTS, LIMIT_EVENTS, WORK_EVENTS } from '../src/ledger/ledger.js';
import { addGoal, assign, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const BRIEF = ['--task', 'Write the notes', '--done-when', 'notes.md exists'];

async function briefOf(home: string, task: string): Promise<string> {
  return withCore(home, async (ledger) => (await ledger.brief(task))!.text);
}

describe('the brief template (FR-10.01–FR-10.04, P06 point 0.7)', () => {
  it('reads the ## headings in order, without comments', () => {
    const parts = sections(
      '# Brief\n\n<!-- top -->\n## Why\n\n<!-- a\nb -->\n## Task\nDo it\n### sub\n',
    );
    expect(parts).toEqual([
      { name: 'Why', text: '' },
      { name: 'Task', text: 'Do it\n### sub' },
    ]);
    expect(() => parseTemplate('# Brief\n\nno parts\n', 'brief.md')).toThrow(/no `##` headings/);
  });

  it('fills Why from the goal, says none for empty Inputs and Outputs, and needs Task and Done when', () => {
    const template = sections('## Why\n## Task\n## Done when\n## Inputs\n## Limits\n## Outputs\n');
    const text = renderBrief({
      template,
      input: { task: 'Do it', done_when: 'it works' },
      goal: 'ship the api',
      limits: [],
    });
    expect(text).toBe(
      `## Why\n\nship the api\n\n## Task\n\nDo it\n\n## Done when\n\nit works\n\n## Inputs\n\nnone\n\n## Outputs\n\nnone\n\n${OUTPUTS_LINE}\n`,
    );
    expect(() => renderBrief({ template, input: { task: 'x' }, goal: 'g', limits: [] })).toThrow(
      /needs its Done when/,
    );
  });
});

describe('`antctl assign` and briefs (FR-09.06, FR-10.02, FR-10.03, FR-10.06)', () => {
  it('writes a brief from the unchanged template, with Limits only when a limit is set', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const first = await assign(home, ['ana', '--goal', goal.slice(-8), ...BRIEF]);
    const text = await briefOf(home, first);
    for (const part of ['## Why', '## Task', '## Done when', '## Inputs', '## Outputs']) {
      expect(text).toContain(part);
    }
    expect(text).toContain('ship the api');
    expect(text).not.toContain('## Limits');
    expect(text).not.toContain('<!--');
    await ok(home, ['limit', 'set', 'bo', 'max_effort', 'medium']);
    const second = await assign(home, ['bo', '--goal', goal.slice(-8), ...BRIEF]);
    expect(await briefOf(home, second)).toContain(
      '## Limits\n\n- max_effort = "medium" (on person:bo, set by you)',
    );
  });

  it('records you as the assigner, and follows an edited template for the next brief', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const task = await assign(home, ['ana', '--goal', goal.slice(-8), ...BRIEF, '--why', 'docs']);
    await withCore(home, async (ledger) => {
      expect(await ledger.task(task)).toMatchObject({
        assigner: 'you',
        owner: 'person:ana',
        lane: 'claude-code/haiku',
        state: 'queued',
      });
      expect((await ledger.taskCreated(task))?.body).toMatchObject({
        assigner: 'you',
        why: 'docs',
      });
    });
    writeFileSync(path.join(home, 'brief.md'), '# Brief\n\n## Task\n\n## Done when\n\n## Risks\n');
    const next = await assign(home, [
      'ana',
      '--goal',
      goal.slice(-8),
      ...BRIEF,
      '--part',
      'Risks=none known',
    ]);
    // A person's brief ends with the working rules (R11), after the template's own parts.
    expect(await briefOf(home, next)).toMatch(
      /^## Task\n\nWrite the notes\n\n## Done when\n\nnotes.md exists\n\n## Risks\n\nnone known\n\n## Working rules\n/,
    );
  });

  it("adds a project's parts only to its tasks' briefs, and reads a brief file", async () => {
    const home = await fleet(['ana']);
    await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
    const mods = path.join(projectDir(home, 'acme'), 'mods');
    mkdirSync(mods, { recursive: true });
    writeFileSync(path.join(mods, 'brief.md'), '## Repo notes\n\nUse pnpm.\n');
    const acme = await addGoal(home, ['ship acme', '--project', 'acme']);
    const other = await addGoal(home, ['ship other']);
    const file = path.join(home, 'my-brief.md');
    writeFileSync(file, '## Task\n\nFrom the file\n\n## Done when\n\nchecked\n');
    const inAcme = await assign(home, ['ana', '--goal', acme.slice(-8), '--brief-file', file]);
    const outside = await assign(home, ['ana', '--goal', other.slice(-8), ...BRIEF]);
    const acmeBrief = await briefOf(home, inAcme);
    expect(acmeBrief).toContain('## Repo notes\n\nUse pnpm.');
    expect(acmeBrief).toContain('## Task\n\nFrom the file');
    expect(await briefOf(home, outside)).not.toContain('Repo notes');
  });

  it('writes the briefs of a plan, and exits 2 without Task or Done when', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const missing = await cli(home, ['assign', 'ana', '--goal', goal.slice(-8), '--task', 'x']);
    expect(missing.code).toBe(EXIT.usage);
    const file = path.join(home, 'plan.toml');
    writeFileSync(file, '[[task]]\nkey = "a"\nto = "ana"\ntask = "Do a"\ndone_when = "a works"\n');
    await ok(home, ['plan', goal.slice(-8), '--file', file]);
    await withCore(home, async (ledger) => {
      const [task] = await ledger.tasks({ goal });
      expect((await ledger.brief(task!.id))?.text).toContain('## Task\n\nDo a');
    });
  });
});

describe('assignment checks (FR-09.07, FR-09.17, FR-09.20, P06 point 0.5)', () => {
  it('takes A to B, B to C, C back to A (only a runaway depth is refused, R11 issue 24), and refuses a part handed on by a non-owner', async () => {
    const home = await fleet(['ana', 'bo', 'cy']);
    const goal = await addGoal(home, ['ship the api']);
    const ana = await liveRun(home, 'person:ana');
    const first = await assign(home, ['bo', '--goal', goal.slice(-8), ...BRIEF], ana.env);
    const bo = await liveRun(home, 'person:bo');
    const second = await assign(home, ['cy', '--part-of', first.slice(-8), ...BRIEF], bo.env);
    await withCore(home, async (ledger) => {
      expect(await ledger.task(second)).toMatchObject({
        assigner: 'person:bo',
        parent: first,
        chain: ['person:ana', 'person:bo'],
      });
    });
    const cy = await liveRun(home, 'person:cy');
    const loop = await cli(
      home,
      ['assign', 'ana', '--part-of', second.slice(-8), ...BRIEF],
      cy.env,
    );
    expect(loop.code, loop.stderr).toBe(0);
    // Only its owner hands on part of a task.
    const notOwn = await cli(
      home,
      ['assign', 'cy', '--part-of', first.slice(-8), ...BRIEF],
      ana.env,
    );
    expect(notOwn.code).toBe(EXIT.refused);
    await withCore(home, async (ledger) => {
      const refused = (await ledger.history({ type: CALL_EVENTS.refused })).map(
        (row) => (row.body as { command: string }).command,
      );
      expect(refused).toContain(`assign --part-of ${first}`);
    });
  });

  it("keeps an assigner limited to one vendor off another vendor's lane", async () => {
    const home = await fleet(['ana', 'bo']);
    await ok(home, ['limit', 'set', 'ana', 'allowed_lanes', 'claude-code/*']);
    const goal = await addGoal(home, ['ship the api']);
    const ana = await liveRun(home, 'person:ana');
    const refused = await cli(
      home,
      ['assign', 'bo', '--goal', goal.slice(-8), '--lane', 'codex/luna', ...BRIEF],
      ana.env,
    );
    expect(refused.code).toBe(EXIT.refused);
    await withCore(home, async (ledger) => {
      expect((await ledger.history({ type: LIMIT_EVENTS.refused })).at(-1)?.body).toMatchObject({
        attempted: 'assign bo',
        key: 'allowed_lanes',
        on: 'person:ana',
      });
    });
    await assign(home, ['bo', '--goal', goal.slice(-8), ...BRIEF], ana.env);
    // A retired or unknown assignee is refused too.
    const nobody = await cli(home, ['assign', 'zed', '--goal', goal.slice(-8), ...BRIEF]);
    expect(nobody.code).toBe(EXIT.refused);
    expect(nobody.stderr).toContain("there's no person zed");
  });

  it('gives a bare lane its task, with credentials only its assigner holds', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const bare = await assign(home, [
      '--bare',
      '--lane',
      'codex/luna',
      '--goal',
      goal.slice(-8),
      ...BRIEF,
    ]);
    await withCore(home, async (ledger) => {
      expect((await ledger.task(bare))?.owner).toBe('bare:codex/luna');
      expect(await briefOf(home, bare)).not.toContain('## Limits');
    });
    const ana = await liveRun(home, 'person:ana');
    const refused = await cli(
      home,
      [
        'assign',
        '--bare',
        '--lane',
        'codex/luna',
        '--goal',
        goal.slice(-8),
        ...BRIEF,
        '--credential',
        'gh',
      ],
      ana.env,
    );
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain("doesn't hold credential gh");
    expect((await cli(home, ['assign', '--bare', '--goal', goal.slice(-8), ...BRIEF])).code).toBe(
      EXIT.usage,
    );
  });
});

describe('moving a task (FR-09.08, P06 point 0.4)', () => {
  it('moves a task by its assigner or you, refuses anyone else, and writes a new brief', async () => {
    const home = await fleet(['ana', 'bo', 'cy']);
    const goal = await addGoal(home, ['ship the api']);
    const ana = await liveRun(home, 'person:ana');
    const task = await assign(home, ['bo', '--goal', goal.slice(-8), ...BRIEF], ana.env);
    const cy = await liveRun(home, 'person:cy');
    const refused = await cli(home, ['assign', 'cy', '--task', task.slice(-8)], cy.env);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain("only the task's assigner (person:ana) or you can move");
    await ok(home, ['limit', 'set', 'cy', 'max_effort', 'low']);
    await ok(home, ['assign', 'cy', '--task', task.slice(-8), '--effort', 'low'], ana.env);
    await withCore(home, async (ledger) => {
      expect(await ledger.task(task)).toMatchObject({ owner: 'person:cy', effort: 'low' });
      expect(await briefOf(home, task)).toContain('person:cy');
      const moves = await ledger.history({ type: WORK_EVENTS.taskMoved });
      expect(moves.at(-1)?.body).toMatchObject({ task, owner: 'person:cy', by: 'person:ana' });
    });
    await ok(home, ['assign', 'bo', '--task', task.slice(-8)]);
    // A running task isn't moved.
    const bo = await liveRun(home, 'person:bo', { task });
    expect(bo.run).toBeTruthy();
    const running = await cli(home, ['assign', 'ana', '--task', task.slice(-8)]);
    expect(running.code).toBe(EXIT.refused);
    expect(running.stderr).toContain('is running');
  });
});

describe('doctor and the template (FR-10.01, P06 phase 3)', () => {
  it('treats a missing or headingless brief.md as a problem with the fix', async () => {
    const home = await fleet([]);
    const brief = async (): Promise<string | undefined> => {
      const findings = await runDoctor({ home, env: {}, homedir: home });
      const found = findings.find((finding) => finding.check === 'brief');
      return found ? `${found.level}: ${found.message}; ${found.fix ?? ''}` : undefined;
    };
    expect(await brief()).toMatch(/^ok/);
    writeFileSync(path.join(home, 'brief.md'), 'no headings\n');
    expect(await brief()).toMatch(/^problem: .*no `##` headings.*init/);
    rmSync(path.join(home, 'brief.md'));
    expect(await brief()).toMatch(/^problem: there's no brief.md.*init/);
  });
});
