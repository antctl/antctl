// FR-18.11 Starting a flow run: `antctl flow start <name> [--input <text> | --input-file <file>]
// [--project <name>] [--force]` starts a flow run and says its id; it refuses a flow with errors
// unless `--force` is given; the input is the run's `input`; with no daemon it says the work won't
// start until one runs, and how to start it. The start runs in this process as the CLI does, on a
// scratch colony, and no model is called: a start writes the run and its first step, and nothing
// runs them (no daemon is started here).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMAND } from '../src/name.js';
import { withCore, fleet, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, projectFolder } from './work-helpers.js';

/** A flow of one step that gets the input; `extra` is put on the step's line. */
function flowText(extra = ''): string {
  return [
    'name = "small"',
    '',
    '[[step]]',
    'id = "think"',
    'who = "claude-code/haiku"',
    'does = "Think it over."',
    'gets = ["input"]',
    'gives = ["thoughts"]',
    ...(extra === '' ? [] : [extra]),
    '',
  ].join('\n');
}

/** A colony with the lanes the flow names, and `flows/<name>.toml` written as `source`. */
async function colonyWith(name: string, source: string): Promise<string> {
  const home = await fleet([]);
  mkdirSync(path.join(home, 'flows'), { recursive: true });
  writeFileSync(path.join(home, 'flows', `${name}.toml`), source);
  return home;
}

/** The id `flow start --json` says of its run. */
async function startedRun(home: string, argv: string[]): Promise<string> {
  const out = JSON.parse(await ok(home, ['flow', 'start', ...argv, '--json'])) as { run: string };
  return out.run;
}

describe('flow start refuses a flow with errors, unless --force (FR-18.11)', () => {
  // `next = "bild"` names a step that isn't in the flow: an error (FR-18.06).
  const broken = flowText('next = "bild"');

  it('refuses a flow with errors: nothing starts, and the refusal says why and how to go on', async () => {
    const home = await colonyWith('broken', broken);
    const refused = await cli(home, ['flow', 'start', 'broken', '--input', 'go']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/flow broken has 1 error, so it doesn't start/);
    // The refusal counts the errors and names the command that lists them. FR-18.11 asks for the
    // error's line and fix here; until it says them, `flow check` has to.
    expect(refused.stderr).toContain(`${COMMAND} flow check broken`);
    const check = await cli(home, ['flow', 'check', 'broken']);
    expect(check.stdout + check.stderr).toMatch(/line \d+/);
    expect(check.stdout + check.stderr).toContain('bild');
    expect(refused.stderr).toMatch(/--force/);
    expect(await ok(home, ['flow', 'runs'])).toMatch(/no flow runs yet/);
  });

  it('with --force it starts all the same, and says it was started with the errors', async () => {
    const home = await colonyWith('broken', broken);
    const started = await cli(home, ['flow', 'start', 'broken', '--input', 'go', '--force']);
    expect(started.code, started.stderr).toBe(0);
    expect(started.stdout).toMatch(/started flow run \S+ of broken/);
    expect(started.stdout).toMatch(/started with 1 error, 0 warnings \(--force\)/);
    const runs = await withCore(home, (ledger) => ledger.flowRuns({ flow: 'broken' }));
    expect(runs).toHaveLength(1);
    // The id it says is the run's, and the first step is there to be done.
    const said = /started flow run (\S+) of broken/.exec(started.stdout)![1]!;
    expect(runs[0]!.id.endsWith(said)).toBe(true);
    const steps = await withCore(home, (ledger) => ledger.flowEntries(runs[0]!.id));
    expect(steps).toEqual([expect.objectContaining({ step: 'think', answer: null })]);
  });

  it('a flow with no errors starts without --force', async () => {
    const home = await colonyWith('small', flowText());
    const run = await startedRun(home, ['small', '--input', 'go']);
    expect(await withCore(home, (ledger) => ledger.flowRun(run))).toMatchObject({ flow: 'small' });
  });
});

describe('flow start puts the input into the run (FR-18.11)', () => {
  it('--input text is the run input', async () => {
    const home = await colonyWith('small', flowText());
    const run = await startedRun(home, ['small', '--input', 'what the run needs to know']);
    expect(await withCore(home, (ledger) => ledger.flowRun(run))).toMatchObject({
      input: 'what the run needs to know',
      inputKind: 'text',
    });
  });

  it('--input-file: the text of the file is the run input', async () => {
    const home = await colonyWith('small', flowText());
    const file = path.join(tempDir(), 'brief.txt');
    writeFileSync(file, 'the brief, read from a file\nover two lines');
    const run = await startedRun(home, ['small', '--input-file', file]);
    expect(await withCore(home, (ledger) => ledger.flowRun(run))).toMatchObject({
      input: 'the brief, read from a file\nover two lines',
      inputKind: 'text',
    });
  });
});

describe('flow start refuses what it cannot take, and starts nothing then (FR-18.11)', () => {
  it('a name no flow has', async () => {
    const home = await colonyWith('small', flowText());
    const missing = await cli(home, ['flow', 'start', 'no-such-flow', '--input', 'go']);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain('no-such-flow');
    expect(await withCore(home, (ledger) => ledger.flowRuns())).toEqual([]);
  });

  it('--input and --input-file together', async () => {
    const home = await colonyWith('small', flowText());
    const file = path.join(tempDir(), 'brief.txt');
    writeFileSync(file, 'from the file');
    const argv = ['flow', 'start', 'small', '--input', 'go', '--input-file', file];
    const both = await cli(home, argv);
    expect(both.code).not.toBe(0);
    expect(both.stderr).toContain('not both');
    expect(await withCore(home, (ledger) => ledger.flowRuns())).toEqual([]);
  });
});

describe('flow start --project (FR-18.11)', () => {
  it('the run belongs to the project', async () => {
    const home = await colonyWith('small', flowText());
    await ok(home, ['project', 'add', 'alpha', projectFolder(home, 'alpha')]);
    const run = await startedRun(home, ['small', '--input', 'go', '--project', 'alpha']);
    const found = await withCore(home, (ledger) => ledger.flowRun(run));
    expect(found).toMatchObject({ flow: 'small', project: 'alpha' });
  });
});

describe('flow start is unique per call (FR-18.11)', () => {
  it('two calls make two flow runs', async () => {
    const home = await colonyWith('small', flowText());
    const first = await startedRun(home, ['small', '--input', 'go']);
    const second = await startedRun(home, ['small', '--input', 'go']);
    expect(second).not.toBe(first);
    const runs = await withCore(home, (ledger) => ledger.flowRuns({ flow: 'small' }));
    expect(runs.map((run) => run.id).sort()).toEqual([first, second].sort());
  });
});

describe('flow start with no daemon says so and how to start one (FR-18.11)', () => {
  it('the output says the work will not start until a daemon runs, and gives the command', async () => {
    const home = await colonyWith('small', flowText());
    const started = await cli(home, ['flow', 'start', 'small', '--input', 'go']);
    expect(started.code, started.stderr).toBe(0);
    expect(started.stdout).toContain(
      `no background helper is running, so nothing starts until one does: start it with \`${COMMAND} daemon --detach\``,
    );
  });
});
