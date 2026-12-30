// P08 phase 10: review by another vendor (FR-06.15, FR-08.21; ADR-0015 points 2–5; P08 points
// 0.13 and 0.14): `assign --reviews` builds the reviewer's lane list with the picker's filters and
// offers another vendor's lanes first, falls back to another model of an allowed vendor recorded as
// `same_vendor`, refuses a `--lane` outside the list, and the review's verdict names its commit.
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pickLane, readPickFacts, reviewAuthorOf, type PickRequest } from '../src/lanes/pick.js';
import { checkReport } from '../src/reports/report.js';
import { BUILT_IN_OUTPUT_TYPES } from '../src/reports/types.js';
import { recordReport } from '../src/runs/runner.js';
import { addGoal, assign, fleet, liveRun, longTaskId, ok, withCore } from './goal-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const SONNET = `
[lanes."claude-code/sonnet"]
tool = "claude-code"
model = "sonnet"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
`;

const BRIEF = ['--task', 'Review the notes', '--done-when', 'a verdict per commit'];
const SHA = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';

/** A fleet: ana writes on claude-code/haiku, rev reviews with other-vendor-review; all lanes ready. */
async function reviewFleet(options: { project?: boolean; unequal?: boolean } = {}) {
  const home = await fleet(['ana']);
  appendFileSync(path.join(home, 'lanes.toml'), SONNET);
  // Sonnet as an equal of haiku, except where a test says otherwise.
  const equal = options.unequal === true ? '' : ', "claude-code/sonnet"';
  appendFileSync(
    path.join(home, 'antctl.toml'),
    `\n[similar]\ncheap = ["claude-code/haiku", "codex/luna"${equal}]\n`,
  );
  await ok(home, [
    'create',
    'person',
    'rev',
    '--lane',
    'claude-code/haiku',
    '--ability',
    'other-vendor-review',
  ]);
  if (options.project) await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
  const goal = await addGoal(home, [
    'ship the notes',
    ...(options.project ? ['--project', 'shop'] : []),
  ]);
  const authored = await assign(home, ['ana', '--goal', goal, ...BRIEF]);
  const run = await liveRun(home, 'person:ana', { task: authored });
  await withCore(home, (ledger) =>
    ledger.setLaneStates(
      ['claude-code/haiku', 'codex/luna', 'claude-code/sonnet'].map((lane) => ({
        lane,
        installed: true,
      })),
    ),
  );
  return { home, goal, authored, run };
}

describe('the lane list of a review (ADR-0015 points 3–4, FR-06.15)', () => {
  it("offers a task written on vendor A's lane to vendor B's lanes first", async () => {
    const f = await reviewFleet();
    const out = await ok(f.home, [
      'assign',
      'rev',
      '--goal',
      f.goal,
      ...BRIEF,
      '--reviews',
      f.authored,
    ]);
    const id = await longTaskId(f.home, out);
    expect(out).toContain('written on anthropic (haiku)');
    expect(out).toContain('offered: codex/luna');
    expect(out).toMatch(/left out: claude-code\/haiku \(its vendor anthropic wrote the work/);
    expect(out).toMatch(/left out: claude-code\/sonnet \(its vendor anthropic wrote the work/);
    expect(out).toContain('picked: codex/luna\n');
    await withCore(f.home, async (ledger) => {
      expect((await ledger.task(id))?.lane).toBe('codex/luna');
      const created = (await ledger.taskCreated(id))!.body as Record<string, unknown>;
      expect(created).toMatchObject({ reviews: f.authored });
      expect(created.same_vendor).toBeUndefined();
      expect((await ledger.brief(id))?.text).toMatch(
        /## Review\n\nReview task \w{8} \(Review the notes\), nothing handed in yet/,
      );
    });
  });

  it('refuses a --lane outside the list (exit 3, recorded), and takes any agent as the reviewer', async () => {
    const f = await reviewFleet();
    const outside = await cli(f.home, [
      'assign',
      'rev',
      '--goal',
      f.goal,
      ...BRIEF,
      '--reviews',
      f.authored,
      '--lane',
      'claude-code/sonnet',
    ]);
    expect(outside.code).toBe(3);
    expect(outside.stderr).toMatch(
      /lane claude-code\/sonnet isn't offered for the review of task \w{8}: its vendor anthropic wrote the work/,
    );
    await withCore(f.home, async (ledger) => {
      const refused = await ledger.history({ type: 'command.refused' });
      expect(JSON.stringify(refused.at(-1)?.body)).toMatch(/isn't offered for the review/);
    });
    const without = await cli(f.home, [
      'assign',
      'ana',
      '--goal',
      f.goal,
      ...BRIEF,
      '--reviews',
      f.authored,
    ]);
    // No ability is needed for it (P92): the models it may use are what keeps it apart from the author.
    expect(without.code, without.stderr).toBe(0);
  });

  it('with one company allowed and no equal model of it, offers its nearest other model', async () => {
    const f = await reviewFleet({ project: true, unequal: true });
    await ok(f.home, ['limit', 'set', 'shop', 'allowed_vendors', 'anthropic']);
    const review = ['assign', 'rev', '--goal', f.goal, ...BRIEF, '--reviews', f.authored];
    expect(await ok(f.home, review)).toContain(
      'picked: claude-code/sonnet, same company as the writer',
    );
    // Something named is never broken: a list of its own isn't widened.
    const named = await cli(f.home, [...review, '--fallback', 'codex/luna']);
    expect(named.code).toBe(3);
    expect(named.stderr).toContain('no model can review task');
  });

  it('takes the model named for the review, whatever its level', async () => {
    const f = await reviewFleet({ unequal: true });
    appendFileSync(
      path.join(f.home, 'lanes.toml'),
      '\n[lanes."codex/sol"]\ntool = "codex"\nmodel = "sol"\nvendor = "openai"\npool = "chatgpt-plan"\ntier = "strong"\n',
    );
    await withCore(f.home, (ledger) =>
      ledger.setLaneStates([{ lane: 'codex/sol', installed: true }]),
    );
    const review = ['assign', 'rev', '--goal', f.goal, ...BRIEF, '--reviews', f.authored];
    expect(await ok(f.home, [...review, '--lane', 'codex/sol'])).toContain('picked: codex/sol');
    // Nothing named: the equal one, not the stronger.
    expect(await ok(f.home, review)).toContain('picked: codex/luna');
  });

  it('with allowed_vendors = ["anthropic"] goes to another model of it and records same_vendor', async () => {
    const f = await reviewFleet({ project: true });
    await ok(f.home, ['limit', 'set', 'shop', 'allowed_vendors', 'anthropic']);
    const out = await ok(f.home, [
      'assign',
      'rev',
      '--goal',
      f.goal,
      ...BRIEF,
      '--reviews',
      f.authored,
    ]);
    const id = await longTaskId(f.home, out);
    expect(out).toMatch(/left out: codex\/luna \(lane codex\/luna is vendor openai's/);
    expect(out).toMatch(/left out: claude-code\/haiku \(its model haiku wrote the work/);
    expect(out).toContain('picked: claude-code/sonnet, same company as the writer');
    const luna = await cli(f.home, [
      'assign',
      'rev',
      '--goal',
      f.goal,
      ...BRIEF,
      '--reviews',
      f.authored,
      '--lane',
      'codex/luna',
    ]);
    expect(luna.code).toBe(3);
    // The review's report row says it was same-vendor, and its verdict names the commit.
    const review = await liveRun(f.home, 'person:rev', { task: id });
    const checked = checkReport(
      {
        status: 'done',
        summary: 'looked at it',
        outputs: `review ${SHA} approve`,
        unsure: 'none',
        next: 'none',
      },
      Date.now(),
      BUILT_IN_OUTPUT_TYPES,
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    await withCore(f.home, async (ledger) => {
      expect((await ledger.taskCreated(id))!.body).toMatchObject({
        reviews: f.authored,
        same_vendor: true,
      });
      await recordReport(ledger, review.identity, checked.report, 'command');
      const row = (await ledger.history({ type: 'run.report' })).at(-1)!;
      expect(row.body).toMatchObject({ reviews: f.authored, same_vendor: true });
    });
    const status = await ok(f.home, ['status', f.goal]);
    expect(status).toMatch(
      new RegExp(
        `reviews:\\n  task \\w{8} reviews task \\w{8} \\(same company as the writer\\): approve ${SHA.slice(0, 12)}`,
      ),
    );
    expect(await ok(f.home, ['task', id])).toContain(
      `(same company as the writer): approve ${SHA.slice(0, 12)}`,
    );
  });
});

describe('a review verdict (ADR-0015 point 5, P08 point 0.13)', () => {
  it('names the commit it is for: a verdict without a sha, or another word, is refused', () => {
    const fields = { status: 'done', summary: 's', unsure: 'none', next: 'none' };
    for (const outputs of [`review approve`, `review ${SHA} looks-good`, 'review xyz approve']) {
      const checked = checkReport({ ...fields, outputs }, Date.now(), BUILT_IN_OUTPUT_TYPES);
      expect(checked.ok, outputs).toBe(false);
      if (!checked.ok)
        expect(checked.problems.join()).toMatch(/isn't in its form: write it like "review/);
    }
    const two = checkReport(
      { ...fields, outputs: `review ${SHA} approve; review 1a2b3c4 changes-requested` },
      Date.now(),
      BUILT_IN_OUTPUT_TYPES,
    );
    expect(two).toMatchObject({
      ok: true,
      report: { outputs: [{ type: 'review' }, { type: 'review' }] },
    });
  });
});

describe("the dispatcher checks a review's lane (ADR-0027, ADR-0015 point 3)", () => {
  it("moves a review to its author's company only when no other has room, and never off a named model", async () => {
    const f = await reviewFleet();
    const id = await longTaskId(
      f.home,
      await ok(f.home, ['assign', 'rev', '--goal', f.goal, ...BRIEF, '--reviews', f.authored]),
    );
    await withCore(f.home, async (ledger) => {
      const facts = await readPickFacts(ledger, f.home);
      const task = (await ledger.task(id))!;
      const author = (await reviewAuthorOf(ledger, f.home, task))!;
      expect(author).toMatchObject({
        vendors: ['anthropic'],
        models: ['haiku'],
        sameVendor: false,
      });
      const request: PickRequest = {
        lane: 'codex/luna',
        effort: 'low',
        low: false,
        fallbacks: ['claude-code/sonnet'],
        assignee: [],
        assigner: [],
        project: [],
        abilities: [],
        abilityParts: new Map(),
        review: author,
      };
      expect(pickLane(facts, request)).toMatchObject({ lane: 'codex/luna' });
      // codex/luna out: a fresh agent of the writer's company looks, and that is said.
      const picked = pickLane(facts, { ...request, skip: ['codex/luna'] });
      expect(picked).toMatchObject({ lane: 'claude-code/sonnet', sameCompany: true });
      // A model named when the review was given is never replaced by the writer's.
      const named = pickLane(facts, { ...request, skip: ['codex/luna'], namedLane: true });
      expect(named.lane).toBeNull();
      expect(named.why).toMatch(/claude-code\/sonnet \(its vendor anthropic wrote the work/);
    });
  });
});
