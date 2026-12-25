// The effort of a flow's step, a person and a process (FR-08.23, FR-14.22, FR-14.24): the nearest one
// named wins (the start or the retry, the step, the agent's own, the settings), what is refused, and
// where it shows. The runs are the fake tool's, started as the dispatcher starts them; no model.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { effortOfTask } from '../src/agents/effort.js';
import { checkFlow } from '../src/flows/check.js';
import { explainFlow, explainLines } from '../src/flows/explain.js';
import { parseFlow } from '../src/flows/parse.js';
import { startWake } from '../src/runs/start.js';
import { assign, fleet, ok } from './goal-helpers.js';
import { give, runFleet, runTask } from './p19-r07-helpers.js';
import { startFlow } from './p26-helpers.js';
import { drive, FAKE_LANE, flowFleet } from './p27-helpers.js';
import { cli } from './work-helpers.js';

const personFile = (home: string, name: string): string =>
  readFileSync(path.join(home, 'persons', name, 'person.toml'), 'utf8');

describe('which effort a run asks for (FR-08.23)', () => {
  it("a job's own, else its person's, else the settings'", async () => {
    const f = await runFleet({ plain: true });
    const effort = async (id: string) => (await runTask(f, id)).run.effort;
    expect(await effort(await give(f, 'one', 'notes'))).toBe('medium');
    await ok(f.home, ['person', 'set', 'ana', '--effort', 'high']);
    expect(await effort(await give(f, 'two', 'notes'))).toBe('high');
    expect(await effort(await give(f, 'three', 'notes', ['--effort', 'low']))).toBe('low');
  }, 60_000);

  it("a person's as it is when the run starts, and what a retry names before it", async () => {
    const f = await runFleet({ plain: true });
    const id = await give(f, 'one', 'notes');
    await ok(f.home, ['person', 'set', 'ana', '--effort', 'xhigh']);
    expect((await runTask(f, id)).run.effort).toBe('xhigh');
    expect((await f.ledger.task(id))?.state).toBe('awaiting-assigner');
    await ok(f.home, ['task', id.slice(-8), 'retry', '--effort', 'low']);
    expect((await runTask(f, id)).run.effort).toBe('low');
  }, 60_000);

  it("a process's, and a person's when it is woken", async () => {
    const f = await runFleet({ plain: true });
    await ok(f.home, [
      ...['create', 'process', 'looker', '--about', 'Look.', '--report-to', 'you'],
      ...['--messages', '--lane', 'fake/silent', '--effort', 'high'],
    ]);
    const id = await assign(f.home, ['looker', '--task', 'look', '--project', 'notes']);
    expect((await runTask(f, id)).run.effort).toBe('high');
    await ok(f.home, ['person', 'set', 'ana', '--effort', 'low']);
    const woken = await startWake(f.deps, { person: 'ana', goal: null, prompt: 'hi', items: [] });
    expect(woken.run.effort).toBe('low');
  }, 60_000);

  it("a step's before its person's, again when a loop comes back, and none left over for the next", async () => {
    const f = await flowFleet();
    await ok(f.home, [
      ...['create', 'person', 'bo', '--lane', FAKE_LANE, '--everywhere', '--effort', 'high'],
    ]);
    f.script(
      ['done', 'done', 'done', 'again', 'ok'].map((one) => `ANSWER: ${one}\nSUMMARY: ${one}`),
    );
    const { run } = await startFlow(
      f.ledger,
      `[[step]]\nid = "lane"\nwho = "${FAKE_LANE}"\neffort = "xhigh"\n
[[step]]\nid = "plain"\nwho = "${FAKE_LANE}"\n
[[step]]\nid = "own"\nwho = "bo"\n
[[step]]\nid = "low"\nwho = "bo"\neffort = "low"\nanswers = ["again", "ok"]\nnext = { again = "low", ok = "end" }\n`,
    );
    const outcomes = await drive(f, run.id);
    expect(outcomes.map((one) => one.run.effort)).toEqual([
      ...['xhigh', 'medium', 'high'],
      ...['low', 'low'],
    ]);
  }, 60_000);

  it('the settings` for an owner whose file does not load, or that is no agent', async () => {
    const home = await fleet(['ana']);
    const of = (owner: string | null) => effortOfTask(home, { owner, effort: null }, 'medium');
    await ok(home, ['person', 'set', 'ana', '--effort', 'high']);
    expect(await of('person:ana')).toBe('high');
    expect(await of('bare:claude-code/haiku')).toBe('medium');
    expect(await of('person:nobody')).toBe('medium');
    expect(await of(null)).toBe('medium');
    writeFileSync(path.join(home, 'persons', 'ana', 'person.toml'), 'effort = "hot"\n');
    expect(await of('person:ana')).toBe('medium');
  });
});

describe("an agent's own effort by command (FR-14.22, FR-14.24)", () => {
  it('is set, shown and taken away again for a person', async () => {
    const home = await fleet(['ana']);
    const before = personFile(home, 'ana');
    expect(await ok(home, ['person', 'show', 'ana'])).toContain('effort: (the default)');
    expect(await ok(home, ['person', 'set', 'ana', '--effort', 'high'])).toContain(
      'effort (default) -> high',
    );
    expect(personFile(home, 'ana')).toMatch(/^effort = "high"$/m);
    expect(await ok(home, ['person', 'show', 'ana'])).toContain('effort: high');
    expect(await ok(home, ['status', 'ana'])).toContain('effort: high');
    // Another change leaves it alone.
    await ok(home, ['person', 'set', 'ana', '--tools', 'read']);
    expect(personFile(home, 'ana')).toMatch(/^effort = "high"$/m);
    expect(await ok(home, ['person', 'set', 'ana', '--no-effort'])).toContain(
      'effort high -> (default)',
    );
    expect(personFile(home, 'ana')).not.toMatch(/^effort/m);
    expect(personFile(home, 'ana').replace(/^tools = "read"\r?\n/m, '')).toBe(before);
  }, 60_000);

  it('is set, shown and taken away again for a process', async () => {
    const home = await fleet([]);
    await ok(home, [
      ...['create', 'process', 'nightly', '--about', 'Look.', '--report-to', 'you'],
      ...['--messages', '--effort', 'low'],
    ]);
    expect(await ok(home, ['process', 'show', 'nightly'])).toContain('effort: low');
    await ok(home, ['process', 'set', 'nightly', '--effort', 'max']);
    expect(await ok(home, ['process', 'show', 'nightly'])).toContain('effort: max');
    await ok(home, ['process', 'set', 'nightly', '--no-effort']);
    expect(await ok(home, ['process', 'show', 'nightly'])).toContain('effort: (the default)');
  }, 60_000);

  it('is refused when it is no level, or above its max_effort', async () => {
    const home = await fleet(['ana']);
    const create = ['create', 'person', 'bo', '--lane', 'claude-code/haiku', '--everywhere'];
    const word = await cli(home, [...create, '--effort', 'hard']);
    expect(word.code).toBe(2);
    expect(word.stderr).toContain('"hard" isn\'t an effort');
    const capped = await cli(home, [...create, '--effort', 'high', '--limit', 'max_effort=low']);
    expect(capped.code).toBe(2);
    expect(capped.stderr).toContain('the effort high is above its limit max_effort = low');
    await ok(home, ['limit', 'set', 'ana', 'max_effort', 'medium']);
    const refused = await cli(home, ['person', 'set', 'ana', '--effort', 'high']);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain('antctl limit set ana max_effort high');
    expect(personFile(home, 'ana')).not.toMatch(/^effort/m);
  }, 60_000);

  it('is kept by a saved fleet, which applies again as the same', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['person', 'set', 'ana', '--effort', 'high']);
    await ok(home, ['fleet', 'save', 'all']);
    const file = path.join(home, 'fleets', 'all.toml');
    const saved = readFileSync(file, 'utf8');
    expect(saved).toContain('effort = "high"');
    expect(await ok(home, ['fleet', 'apply', '-f', file, '--dry-run'])).toMatch(/same +person ana/);
    writeFileSync(file, saved.replace('effort = "high"', 'effort = "hot"'));
    const bad = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(bad.code).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain('`effort` must be one of');
    writeFileSync(file, saved.replace('effort = "high"', 'effort = "low"'));
    await ok(home, ['fleet', 'apply', '-f', file]);
    expect(personFile(home, 'ana')).toMatch(/^effort = "low"$/m);
  }, 60_000);
});

describe("a flow step's effort in the file (FR-08.23)", () => {
  const known = { persons: ['ana'], processes: [], lanes: ['a/x'] };
  const errors = (step: string): string[] =>
    checkFlow(parseFlow(`[[step]]\nid = "s"\n${step}\n`, 'f'), known)
      .filter((one) => one.level === 'error' && one.key === 'effort')
      .map((one) => one.what);

  it('is a level, on a step that a model does', () => {
    expect(errors('who = "ana"\neffort = "high"')).toEqual([]);
    expect(errors('who = "a/x"\neffort = "max"')).toEqual([]);
    expect(errors('who = "ana"\neffort = "hihg"')).toEqual([
      '`effort` must be one of low, medium, high, xhigh, max',
    ]);
    for (const actor of ['cmd = "echo hi"', 'who = "you"', 'who = "session:abc"']) {
      expect(errors(`${actor}\neffort = "high"`), actor).toEqual([
        '`effort` only applies to a step run by a lane, person or process',
      ]);
    }
  });

  it('is explained beside who does the step, and only when the file names it', () => {
    const explained = explainFlow(
      parseFlow(
        '[[step]]\nid = "s"\nwho = "ana"\neffort = "high"\n[[step]]\nid = "t"\nwho = "ana"\n',
        'f',
      ),
    );
    const lines = explainLines(explained);
    expect(lines).toContain('1. s: ana at high effort');
    expect(lines).toContain('2. t: ana');
  });
});
