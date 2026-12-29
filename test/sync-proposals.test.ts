// What a sync may propose besides persons and processes: flows and ready setups (FR-14.16,
// FR-16.24): what is accepted as a proposal, what is refused when it's raised, and what `decide`
// makes of the accepted ones.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { flowFile } from '../src/flows/load.js';
import { ENV_PREFIX, RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import {
  makingOrder,
  parseProposals,
  proposalsQuestion,
  shellWord,
  type Proposal,
} from '../src/sync/proposals.js';
import { SYNC_EVENTS } from '../src/sync/sources.js';
import { noStore } from './fake-store.js';
import { assign, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli, projectFolder, type CliResult } from './work-helpers.js';

const ABOUT = {
  seen: 'seen five times',
  does: 'does the tidying',
  who: 'ana does each step',
  cost: 'about 20k tokens',
};

function flow(name: string, file: string, extra: object = {}) {
  const argv = ['create', 'flow', name, '-f', file];
  return { kind: 'flow', title: name, from: ['s1'], argv, about: ABOUT, ...extra };
}

function setup(name: string, options: string[] = [], extra: object = {}) {
  const argv = ['setups', 'use', name, ...options];
  return { kind: 'setup', title: name, from: ['s1'], argv, about: ABOUT, ...extra };
}

function person(name: string) {
  const argv = ['create', 'person', name, '--lane', 'claude-code/haiku', '--everywhere'];
  return { kind: 'person', title: name, from: ['s1'], argv };
}

describe('a proposed flow or setup (FR-14.16, FR-16.24)', () => {
  const refused = (...list: object[]) => expect(() => parseProposals(list));

  it('is accepted', () => {
    const list = parseProposals([
      flow('tidy', 'tidy.toml'),
      setup('reviewer', ['--model', 'reviewer=codex/luna', '--name=reviewer=rita']),
    ]);
    expect(list.map((one) => one.kind)).toEqual(['flow', 'setup']);
  });

  it('is refused without `about`', () => {
    refused(flow('tidy', 'tidy.toml', { about: undefined })).toThrow(/a flow has `about`/);
    refused(setup('reviewer', [], { about: undefined })).toThrow(/a setup has `about`/);
  });

  it("is refused when a flow's command has anything extra, or reads stdin", () => {
    const argv = (...words: string[]) => flow('tidy', 'x', { argv: words });
    for (const words of [
      ['create', 'flow', 'tidy', '-f', 'tidy.toml', '--force'],
      ['--safe', 'create', 'flow', 'tidy', '-f', 'tidy.toml'],
      ['create', 'flow', 'tidy', '-f', '-'],
      ['create', 'flow', 'tidy', '--file=-'],
    ]) {
      refused(argv(...words)).toThrow(/a flow's `argv` is exactly/);
    }
  });

  it('is refused when `create flow` or `setups use` comes under another kind', () => {
    const under = (argv: string[]) => ({ kind: 'person', title: 'x', from: ['s1'], argv });
    for (const before of [[], ['--safe'], ['--json'], ['--colony', 'c'], ['--colony=c']]) {
      refused(under([...before, 'create', 'flow', 'tidy', '-f', 'tidy.toml'])).toThrow(
        /only a proposal of kind `flow`/,
      );
      refused(under([...before, 'setups', 'use', 'reviewer'])).toThrow(
        /only a proposal of kind `setup`/,
      );
    }
  });

  it("is refused when a setup's command has another option", () => {
    for (const options of [['--json'], ['--safe'], ['--colony', 'x=y'], ['--force']]) {
      refused(setup('reviewer', options)).toThrow(/a setup's `argv` is exactly/);
    }
  });

  it('is refused when its command answers for you: `answer`, `decide` or `flow answer`', () => {
    const under = (argv: string[]) => ({ kind: 'setting', title: 'x', from: ['s1'], argv });
    for (const before of [[], ['--safe'], ['--colony', 'c']]) {
      for (const command of ['answer', 'decide']) {
        refused(under([...before, command, 'abc123', 'all'])).toThrow(
          /a proposal's command can't be one of answer, /,
        );
      }
      refused(under([...before, 'flow', 'answer', 'abc123', 'yes'])).toThrow(
        /a proposal can't answer a flow for you/,
      );
    }
  });

  it('is one of at most three flows and setups together', () => {
    const three = [flow('a', 'a.toml'), flow('b', 'b.toml'), setup('reviewer')];
    expect(parseProposals([...three, person('dee')])).toHaveLength(4);
    refused(...three, setup('second-opinion')).toThrow(/at most 3 flows and setups/);
  });

  it('may not name the same flow twice', () => {
    refused(flow('tidy', 'a.toml'), flow('tidy', 'b.toml')).toThrow(/the same flow twice/);
  });

  it('only as a setup may have a `folder`', () => {
    expect(parseProposals([setup('reviewer', [], { folder: '/work' })])).toHaveLength(1);
    refused(flow('tidy', 'tidy.toml', { folder: '/work' })).toThrow(/only a setup has a `folder`/);
    refused({ ...person('dee'), folder: '/work' }).toThrow(/only a setup has a `folder`/);
  });

  it('is made after projects, persons and processes, and before settings and diffs', () => {
    const kinds = ['diff', 'setting', 'flow', 'setup', 'process', 'person', 'project'];
    const list = kinds.map((kind) => ({ kind })) as Proposal[];
    const order = makingOrder(list, [...list.keys()]).map((at) => list[at]!.kind);
    expect(order).toEqual(['project', 'person', 'process', 'setup', 'flow', 'setting', 'diff']);
  });
});

describe('the question about a proposed flow or setup (FR-14.16)', () => {
  it('shows what was seen, what it does, who does it and what a run uses', () => {
    const question = proposalsQuestion(
      'Found these.',
      parseProposals([flow('tidy', 'tidy.toml'), setup('reviewer')]),
    );
    for (const [key, value] of Object.entries(ABOUT)) {
      expect(question.split(`   ${key}: ${value}\n`)).toHaveLength(3);
    }
  });

  it('keeps a word usable as typed in a shell', () => {
    expect(shellWord('C:\\work\\tidy.toml')).toBe('"C:\\work\\tidy.toml"');
    expect(shellWord('two words')).toBe('"two words"');
    expect(shellWord('say "hi"')).toBe('\'say "hi"\'');
    expect(shellWord('costs $HOME')).toBe("'costs $HOME'");
    // A line break is written as `\n`, so the word stays on the question's one line.
    expect(shellWord('one\ntwo')).toBe('"one\\ntwo"');
  });
});

// Raising and deciding, in-process, with the built setups.

const EXAMPLES = path.join(REPO_DIR, 'dist', 'examples');

/** `antctl <argv>` as you, from the folder `cwd`. */
async function antctl(home: string, cwd: string, argv: string[]): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith(ENV_PREFIX)),
  );
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env,
    cwd,
    homedir: tempDir(),
    examplesDir: EXAMPLES,
    credentialStore: noStore,
  });
  return { code, stdout, stderr };
}

const SONNET = `
[lanes."claude-code/sonnet"]
tool = "claude-code"
model = "sonnet"
vendor = "anthropic"
pool = "claude-plan"
tier = "mid"
`;

/** A colony with person `ana` and ready lanes, and a git project folder beside it. */
async function colony(lanes = ['claude-code/haiku', 'claude-code/sonnet', 'codex/luna']) {
  const home = await fleet(['ana']);
  appendFileSync(path.join(home, 'lanes.toml'), SONNET);
  await withCore(home, (ledger) =>
    ledger.setLaneStates(lanes.map((lane) => ({ lane, installed: true, reason: 'a test' }))),
  );
  const folder = projectFolder(home, 'site');
  expect(spawnSync('git', ['init', '-q', folder]).status).toBe(0);
  return { home, folder };
}

/** A flow file of one step by `who`, beside the colony. */
function flowToml(home: string, name: string, who: string, more = ''): string {
  const file = path.join(path.dirname(home), `${name}-proposed.toml`);
  writeFileSync(
    file,
    `name = "${name}"\n\n[[step]]\nid = "do"\nwho = "${who}"\ndoes = "Tidy up."\n${more}`,
  );
  return file;
}

function raise(home: string, folder: string, proposals: object[]): Promise<CliResult> {
  const file = path.join(tempDir(), 'proposals.json');
  writeFileSync(file, JSON.stringify(proposals));
  return antctl(home, folder, ['request', 'you', 'Found these.', '--proposals', file]);
}

/** Raises `proposals` and returns the request's id. */
async function raised(home: string, folder: string, proposals: object[]): Promise<string> {
  const result = await raise(home, folder, proposals);
  expect(result.code, result.stderr).toBe(0);
  return /^request (\S+) to you/.exec(result.stdout)![1]!;
}

/** Raising `proposals` fails with `said`, and no request is raised. */
async function expectRefused(
  home: string,
  folder: string,
  proposals: object[],
  ...said: RegExp[]
): Promise<string> {
  const result = await raise(home, folder, proposals);
  expect(result.code, result.stdout).not.toBe(0);
  for (const one of said) expect(result.stderr).toMatch(one);
  const rows = await withCore(home, (l) => l.history({ type: 'request.raised' }));
  expect(rows).toHaveLength(0);
  return result.stderr;
}

/** `decide`, run from the colony's folder, not the one the request was raised in. */
async function decide(home: string, id: string, answer: string): Promise<string> {
  const result = await antctl(home, home, ['decide', id, answer]);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

const agentNames = (home: string): Promise<string[]> =>
  withCore(home, async (ledger) => (await ledger.agents()).map((one) => one.name).sort());

describe('raising proposed flows and setups (FR-14.16, FR-16.24)', () => {
  it('refuses a flow with an error, and one that names a person nobody has or proposes', async () => {
    const { home, folder } = await colony();
    const bad = flowToml(home, 'tidy', 'ana', 'next = "nowhere"\n');
    await expectRefused(home, folder, [flow('tidy', bad)], /proposal 1: flow tidy can't run/);
    const ghost = flowToml(home, 'sweep', 'ghost');
    await expectRefused(home, folder, [flow('sweep', ghost)], /ghost/);
  });

  it('refuses a flow or person name the colony has', async () => {
    const { home, folder } = await colony();
    await ok(home, ['create', 'flow', 'tidy', '-f', flowToml(home, 'tidy', 'ana')]);
    await expectRefused(
      home,
      folder,
      [flow('tidy', flowToml(home, 'tidy', 'ana'))],
      /has a flow named "tidy" already/,
    );
    await ok(home, ['create', 'person', 'reviewer', '--lane', 'codex/luna', '--everywhere']);
    await expectRefused(
      home,
      folder,
      [setup('reviewer')],
      /has a person named "reviewer" already; give another with --name reviewer=<name>/,
    );
  });

  it("refuses a retired name for a setup's person", async () => {
    const { home, folder } = await colony();
    await ok(home, ['create', 'person', 'reviewer', '--lane', 'codex/luna', '--everywhere']);
    await ok(home, ['retire', 'person', 'reviewer']);
    await expectRefused(home, folder, [setup('reviewer')], /"reviewer" was used .* since retired/);
  });

  it('refuses a setup with an open blank', async () => {
    const { home, folder } = await colony();
    await expectRefused(home, folder, [setup('second-opinion')], /there's no answer for test/);
  });

  it('refuses a setup whose models need a vendor that is missing', async () => {
    const { home, folder } = await colony(['claude-code/haiku', 'claude-code/sonnet']);
    await expectRefused(
      home,
      folder,
      [setup('second-opinion', ['--set', 'test=node -v'])],
      /needs .*vendor/,
    );
  });

  it("refuses a setup's person name that another proposal has too", async () => {
    const { home, folder } = await colony();
    await expectRefused(
      home,
      folder,
      [person('reviewer'), setup('reviewer')],
      /proposal 2: proposal 1 has a person named "reviewer" too/,
    );
  });

  it('says each of two bad setups on its own line', async () => {
    const { home, folder } = await colony();
    await ok(home, ['create', 'person', 'reviewer', '--lane', 'codex/luna', '--everywhere']);
    const said = await expectRefused(home, folder, [setup('second-opinion'), setup('reviewer')]);
    const lines = said.split('\n').filter((line) => line.startsWith('- proposal '));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- proposal 1: there's no answer for test/);
    expect(lines[1]).toMatch(/^- proposal 2: .*"reviewer"/);
  });

  it('accepts a flow that uses a person proposed with it', async () => {
    const { home, folder } = await colony();
    await raised(home, folder, [person('dee'), flow('tidy', flowToml(home, 'tidy', 'dee'))]);
  });

  it('accepts a flow that uses a person a proposed setup makes', async () => {
    const { home, folder } = await colony();
    const file = flowToml(home, 'tidy', 'reviewer');
    await raised(home, folder, [flow('tidy', file), setup('reviewer')]);
  });
});

describe('deciding on proposed flows and setups (FR-14.16, FR-16.24)', () => {
  it('saves an accepted flow', async () => {
    const { home, folder } = await colony();
    const id = await raised(home, folder, [flow('tidy', flowToml(home, 'tidy', 'ana'))]);
    expect(await decide(home, id, 'all')).toContain('1. tidy: made: created flow tidy');
    expect(existsSync(flowFile(home, 'tidy'))).toBe(true);
  });

  it('makes the accepted ones on `answer` too, and hands its note on', async () => {
    const { home, folder } = await colony();
    const id = await raised(home, folder, [flow('tidy', flowToml(home, 'tidy', 'ana'))]);
    const bad = await antctl(home, home, ['answer', id, 'yes']);
    expect(bad.code, bad.stdout).toBe(2);
    const said = await antctl(home, home, ['answer', id, 'all', '--note', 'and no more']);
    expect(said.code, said.stderr).toBe(0);
    expect(said.stdout).toContain('1. tidy: made: created flow tidy');
    expect(existsSync(flowFile(home, 'tidy'))).toBe(true);
    const request = await withCore(home, async (ledger) =>
      ledger.request((await ledger.idsEndingWith('requests', id))[0]!),
    );
    expect(request?.state).toBe('answered');
    expect(request?.answer).toMatch(/^accepted 1\n[^]*\n\nand no more$/);
  });

  it('are not answered by a desk whose vendor may not see the folder any more', async () => {
    const { home, folder } = await colony();
    // Synced before it was a project, so its task names none.
    const task = await assign(home, ['ana', '--task', 'look at the sessions']);
    const { identity } = await liveRun(home, 'person:ana', { task });
    const id = await withCore(home, async (ledger) => {
      await ledger.append({ type: SYNC_EVENTS.requested, body: { task, folder } });
      const asked = await ledger.as(runCaller(identity)).raiseRequest({
        ...{ to: 'you', question: 'Found these.' },
        proposals: [flow('tidy', flowToml(home, 'tidy', 'ana'))],
      });
      return asked.id;
    });
    const name = 'late';
    await ok(home, ['project', 'add', name, folder]);
    await ok(home, ['limit', 'set', name, 'allowed_vendors', 'anthropic']);
    const env = await withCore(home, async (ledger) => {
      const run = await ledger.startRun({
        kind: 'desk',
        lane: 'codex/luna',
        why: 't',
        effort: 'low',
      });
      const { token } = await tokenForTurn(ledger, {
        ...{ run: run.id, task: null, runKind: 'desk', turn: 1, agent: null },
      });
      return { [RUN_TOKEN_ENV]: token };
    });
    for (const command of ['answer', 'decide']) {
      const tried = await cli(home, [command, id, 'all'], env);
      expect(tried.code, command).not.toBe(0);
      expect(tried.stderr, command).toContain(`hidden for project ${name}`);
    }
    expect(existsSync(flowFile(home, 'tidy'))).toBe(false);
  });

  it("says a flow whose person wasn't accepted is saved with errors", async () => {
    const { home, folder } = await colony();
    const file = flowToml(home, 'tidy', 'dee');
    const id = await raised(home, folder, [person('dee'), flow('tidy', file)]);
    const said = await decide(home, id, '2');
    expect(said).toMatch(/2\. tidy: saved with errors\n {3}.*dee/);
    expect(existsSync(flowFile(home, 'tidy'))).toBe(true);
    expect(await agentNames(home)).not.toContain('dee');
  });

  it('leaves a flow made meanwhile as it is', async () => {
    const { home, folder } = await colony();
    const id = await raised(home, folder, [flow('tidy', flowToml(home, 'tidy', 'ana'))]);
    await ok(home, ['create', 'flow', 'tidy', '-f', flowToml(home, 'tidy', 'ana', '# mine\n')]);
    const mine = readFileSync(flowFile(home, 'tidy'), 'utf8');
    // The proposed file differs from yours again, so replacing yours would show.
    flowToml(home, 'tidy', 'ana');
    expect(await decide(home, id, 'all')).toContain(
      'refused: the colony has a flow named tidy by now',
    );
    expect(readFileSync(flowFile(home, 'tidy'), 'utf8')).toBe(mine);
  });

  it('makes an accepted setup in the folder it was raised in, and says how to start it', async () => {
    const { home, folder } = await colony();
    const id = await raised(home, folder, [setup('reviewer')]);
    const said = await decide(home, id, 'all');
    expect(said).toContain('1. reviewer: made: added project ');
    expect(said).toContain('person reviewer');
    expect(said).toMatch(/\n {3}start it: antctl assign reviewer --task /);
    const projects = await withCore(home, (ledger) => ledger.projects());
    expect(projects.map((one) => path.basename(one.path ?? ''))).toContain(path.basename(folder));
    expect(await agentNames(home)).toContain('reviewer');
  });

  it('refuses a name taken after the request, with the --name fix', async () => {
    const { home, folder } = await colony();
    const id = await raised(home, folder, [setup('reviewer')]);
    await ok(home, ['create', 'person', 'reviewer', '--lane', 'codex/luna', '--everywhere']);
    const said = await decide(home, id, 'all');
    expect(said).toContain('1. reviewer: refused or failed');
    expect(said).toContain('--name reviewer=<name>');
  });

  it('says a folder that is gone', async () => {
    const { home, folder } = await colony();
    const id = await raised(home, folder, [setup('reviewer')]);
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    const said = await decide(home, id, 'all');
    expect(said).toMatch(/1\. reviewer: not made: the folder it was proposed for, .*, is gone/);
    expect(await agentNames(home)).not.toContain('reviewer');
  });

  it('makes nothing when the answer is `none`', async () => {
    const { home, folder } = await colony();
    const file = flowToml(home, 'tidy', 'ana');
    const id = await raised(home, folder, [setup('reviewer'), flow('tidy', file)]);
    expect(await decide(home, id, 'none')).toContain('is answered: none');
    expect(existsSync(flowFile(home, 'tidy'))).toBe(false);
    expect(await agentNames(home)).toEqual(['ana']);
    expect(await withCore(home, (ledger) => ledger.projects())).toHaveLength(0);
  });
});
