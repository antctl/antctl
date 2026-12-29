// P24 (words to a flow) checks on fleets and procedures: `fleet save` then `fleet apply --dry-run` of
// that file is all `same`; an apply with one bad section writes nothing; a `[[rule]]` section is
// refused (question 2); a retired name and invalid merged settings are refused; a colony with
// `persons/x/flows/` still lists x's procedures and `doctor` notes the folder (point 14). No model
// is called.
// Covers FR-18.39, FR-18.40.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildContext, declaredInstructionFiles } from '../src/context/build.js';
import { main } from '../src/cli/main.js';
import { PartsLoader } from '../src/mods/loader.js';
import { SETTINGS_FILE } from '../src/name.js';
import { core, ok } from './goal-helpers.js';
import { noStore } from './fake-store.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const EXAMPLES = path.join(REPO_DIR, 'examples', 'flows');

/** A check command, then a cheap step that reads its log. */
const NIGHTLY_CHECK = `name = "nightly-check"

[[step]]
id = "check"
cmd = "pnpm test"
gives = ["check-log"]

[[step]]
id = "read-log"
who = "claude-code/haiku"
does = "Read the check log."
gets = ["check-log"]
tools = "none"
answers = ["ok", "problems"]
next = { ok = "end", problems = "escalate" }
`;

/** Three model steps, the last of which may send the work back. */
const PLAN_BUILD_REVIEW = `name = "plan-build-review"

[[step]]
id = "plan"
who = "claude-code/opus"
does = "Plan the change."
gets = ["input"]
gives = ["plan"]
tools = "read"

[[step]]
id = "build"
who = "claude-code/sonnet"
does = "Build the change as planned."
gets = ["plan", "review"]
gives = ["work"]
tools = "edit"

[[step]]
id = "review"
who = "claude-code/opus"
does = "Review the work against the plan."
gets = ["plan", "work"]
gives = ["review"]
tools = "read"
answers = ["pass", "fail"]
next = { pass = "end", fail = "build" }
loop = { max = 2 }
`;

/** `source` as a file of its own, for `-f`. */
function flowFile(name: string, source: string): string {
  const file = path.join(tempDir(), `${name}.toml`);
  writeFileSync(file, source);
  return file;
}

/** A colony with the lanes the flows use. */
async function colony(): Promise<string> {
  const home = await folder();
  appendFileSync(
    path.join(home, 'lanes.toml'),
    ['opus', 'sonnet', 'haiku']
      .map(
        (model) =>
          `\n[lanes."claude-code/${model}"]\ntool = "claude-code"\nmodel = "${model}"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "cheap"\n`,
      )
      .join(''),
  );
  return home;
}

/** A colony with two persons, a process, two flows and a changed setting. */
async function filled(): Promise<string> {
  const home = await colony();
  await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku', '--everywhere']);
  await ok(home, ['create', 'person', 'bo', '--lane', 'claude-code/sonnet']);
  const files = path.join(tempDir(), 'process-files');
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, 'process.md'), 'Tidy up every night.\n');
  await ok(home, [
    'create',
    'process',
    'nightly',
    '--report-to',
    'you',
    '--schedule',
    '0 3 * * *',
    '--lane',
    'claude-code/haiku',
    '--files',
    files,
  ]);
  await ok(home, ['create', 'flow', 'summary', '-f', path.join(EXAMPLES, 'summary.toml')]);
  await ok(home, [
    'create',
    'flow',
    'nightly-check',
    '-f',
    flowFile('nightly-check', NIGHTLY_CHECK),
  ]);
  const settings = path.join(home, SETTINGS_FILE);
  writeFileSync(
    settings,
    readFileSync(settings, 'utf8').replace('cycle_seconds = 15', 'cycle_seconds = 20'),
  );
  return home;
}

/** The lines of a dry run that name a part: its verb and the rest. */
function parts(text: string): { verb: string; part: string }[] {
  return text
    .split('\n')
    .map((line) => /^ {2}(add|change|same)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ verb: match[1]!, part: match[2]! }));
}

async function withStdin(home: string, argv: string[], stdin: string) {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
    env: {},
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    readAll: () => Promise.resolve(stdin),
  } as never);
  return { code, stdout, stderr };
}

/** Persons and processes in the ledger, and the flow files, and the staging folders left behind. */
async function state(home: string): Promise<{
  agents: string[];
  flows: string[];
  persons: string[];
  stage: string[];
}> {
  const ledger = await core(home);
  try {
    const list = (dir: string): string[] =>
      existsSync(path.join(home, dir)) ? readdirSync(path.join(home, dir)).sort() : [];
    return {
      agents: (await ledger.agents()).map((agent) => agent.name).sort(),
      flows: list('flows'),
      persons: list('persons'),
      stage: list('runs').filter((name) => name.startsWith('.fleet-stage')),
    };
  } finally {
    await ledger.close();
  }
}

describe('fleet save, then fleet apply --dry-run (P24 points 12, 13)', () => {
  it('writes fleets/<name>.toml, lists what it could not capture, and applies back as all `same`', async () => {
    const home = await filled();
    const saved = await ok(home, ['fleet', 'save', 'main']);
    expect(saved).toMatch(/wrote fleets\/main\.toml: 2 person\(s\), 1 process\(es\), 2 flow\(s\)/);
    expect(saved).toMatch(/not captured:/);
    expect(saved).toMatch(/credential values/);
    expect(saved).toMatch(/lanes\.toml is this machine's/);
    expect(saved).toMatch(/knowledge\/, memory\/ and procedures\//);
    const file = path.join(home, 'fleets', 'main.toml');
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^name = "main"$/m);
    expect(text).toMatch(/^\[\[person\]\]$/m);
    expect(text).toMatch(/^\[\[process\]\]$/m);
    expect(text).toMatch(/^\[\[flow\]\]$/m);
    expect(text).toMatch(/^\[settings\.daemon\]$/m);
    expect(text).toMatch(/cycle_seconds = 20/);

    const dry = await cli(home, ['fleet', 'apply', '-f', file, '--dry-run']);
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    const listed = parts(dry.stdout);
    expect(listed.length).toBeGreaterThanOrEqual(6);
    expect(
      listed.filter((one) => one.verb !== 'same'),
      dry.stdout,
    ).toEqual([]);
    expect(listed.map((one) => one.part)).toEqual(
      expect.arrayContaining(['person ana', 'person bo', 'process nightly', 'flow summary']),
    );
    expect(dry.stdout).toMatch(/no errors: it can be applied/);
    // A dry run changed nothing.
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('saves to -o <file> and reads the same file back from stdin', async () => {
    const home = await filled();
    const out = path.join(tempDir(), 'my-fleet.toml');
    const saved = await ok(home, ['fleet', 'save', 'mine', '-o', out]);
    expect(saved).toContain(out);
    expect(existsSync(out)).toBe(true);
    expect(existsSync(path.join(home, 'fleets', 'mine.toml'))).toBe(false);
    const dry = await withStdin(
      home,
      ['fleet', 'apply', '-f', '-', '--dry-run'],
      readFileSync(out, 'utf8'),
    );
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    expect(parts(dry.stdout).filter((one) => one.verb !== 'same')).toEqual([]);
  });

  it('applies a saved fleet to another colony: all added, then all `same`, files in file history', async () => {
    const source = await filled();
    await ok(source, ['fleet', 'save', 'main']);
    const file = path.join(source, 'fleets', 'main.toml');
    const target = await colony();
    const dry = await cli(target, ['fleet', 'apply', '-f', file, '--dry-run']);
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    expect(parts(dry.stdout).filter((one) => one.verb === 'add').length).toBeGreaterThanOrEqual(5);
    // The dry run wrote nothing.
    expect((await state(target)).agents).toEqual([]);
    expect(existsSync(path.join(target, 'flows', 'summary.toml'))).toBe(false);

    const applied = await cli(target, ['fleet', 'apply', '-f', file]);
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    expect(applied.stdout).toMatch(/added person ana/);
    expect(applied.stdout).toMatch(/added flow summary/);
    const after = await state(target);
    expect(after.agents.join(' ')).toMatch(/ana.*bo.*nightly|ana.*nightly.*bo|bo.*nightly.*ana/s);
    expect(after.flows).toEqual(['nightly-check.toml', 'summary.toml']);
    expect(after.persons).toEqual(expect.arrayContaining(['ana', 'bo']));
    expect(after.stage).toEqual([]);
    expect(readFileSync(path.join(target, SETTINGS_FILE), 'utf8')).toMatch(/cycle_seconds = 20/);
    // Recorded in file history.
    expect(await ok(target, ['history', 'flows/summary.toml'])).toMatch(/created/);

    const again = await cli(target, ['fleet', 'apply', '-f', file, '--dry-run']);
    expect(again.code, again.stdout + again.stderr).toBe(0);
    expect(
      parts(again.stdout).filter((one) => one.verb !== 'same'),
      again.stdout,
    ).toEqual([]);
  });

  it('shows a changed part as `change`, never removing what the file does not name', async () => {
    const home = await filled();
    await ok(home, ['fleet', 'save', 'main']);
    const file = path.join(home, 'fleets', 'main.toml');
    // Edit one person's lane in the file; add nothing else.
    const edited = readFileSync(file, 'utf8').replace(
      /(name = "bo"\nlane = )"claude-code\/sonnet"/,
      '$1"claude-code/opus"',
    );
    expect(edited).not.toBe(readFileSync(file, 'utf8'));
    writeFileSync(file, edited);
    const dry = await cli(home, ['fleet', 'apply', '-f', file, '--dry-run']);
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    expect(
      parts(dry.stdout)
        .filter((one) => one.verb === 'change')
        .map((one) => one.part),
    ).toEqual(['person bo']);
    // A file with just one person leaves the others alone (nothing not in the file is removed).
    const small = path.join(tempDir(), 'small.toml');
    writeFileSync(
      small,
      'name = "small"\n\n[[person]]\nname = "cy"\nlane = "claude-code/haiku"\neverywhere = true\n',
    );
    const applied = await cli(home, ['fleet', 'apply', '-f', small]);
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    const after = await state(home);
    expect(after.persons).toEqual(expect.arrayContaining(['ana', 'bo', 'cy']));
  });

  // P24 review: "fleet save names a flow by its file, so a renamed copy round-trips as same".
  it('a flow saved under another name than its own `name` key still round-trips as `same`', async () => {
    const home = await colony();
    // The flow's own name is plan-build-review; saved here as `pbr`.
    await ok(home, [
      'create',
      'flow',
      'pbr',
      '-f',
      flowFile('plan-build-review', PLAN_BUILD_REVIEW),
    ]);
    await ok(home, ['fleet', 'save', 'main']);
    const dry = await cli(home, [
      'fleet',
      'apply',
      '-f',
      path.join(home, 'fleets', 'main.toml'),
      '--dry-run',
    ]);
    expect(
      parts(dry.stdout).filter((one) => one.verb !== 'same'),
      dry.stdout,
    ).toEqual([]);
  });
});

describe('an apply is all or nothing (P24 point 12)', () => {
  const GOOD_PERSON =
    '[[person]]\nname = "newbie"\nlane = "claude-code/haiku"\neverywhere = true\n';
  const GOOD_FLOW =
    '[[flow]]\nname = "fine"\n\n[[flow.step]]\nwho = "claude-code/haiku"\ndoes = "ok"\ngets = ["input"]\n';

  async function untouched(home: string, before: Awaited<ReturnType<typeof state>>): Promise<void> {
    expect(await state(home)).toEqual(before);
    expect(existsSync(path.join(home, 'persons', 'newbie'))).toBe(false);
    expect(existsSync(path.join(home, 'flows', 'fine.toml'))).toBe(false);
  }

  it('writes nothing when one flow section has an error, and reports it with its line and fix', async () => {
    const home = await colony();
    const before = await state(home);
    const source = `name = "mixed"\n\n${GOOD_PERSON}\n${GOOD_FLOW}\n[[flow]]\nname = "bad"\n\n[[flow.step]]\nwho = "claude-code/haiku"\nnext = "nowhere"\ngets = ["input"]\n`;
    const file = path.join(tempDir(), 'mixed.toml');
    writeFileSync(file, source);
    const result = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(result.code).not.toBe(0);
    const line = source.split('\n').findIndex((one) => one.includes('next = "nowhere"')) + 1;
    expect(result.stdout).toMatch(/flow bad:/);
    expect(result.stdout).toContain(`line ${line}`);
    expect(result.stdout).toMatch(/`next` names `nowhere`, which is no step/);
    expect(result.stdout).toMatch(/fix: /);
    expect(result.stdout).toMatch(/1 error\(s\): nothing would be written/);
    await untouched(home, before);
  });

  it('writes nothing when one person section has an unknown key, a bad type or no lane', async () => {
    for (const bad of [
      '[[person]]\nname = "oops"\nlane = "claude-code/haiku"\nlnae = "x"\n',
      '[[person]]\nname = "oops"\nlane = "claude-code/haiku"\neverywhere = "yes"\n',
      '[[person]]\nname = "oops"\n',
    ]) {
      const home = await colony();
      const before = await state(home);
      const file = path.join(tempDir(), 'bad.toml');
      writeFileSync(file, `name = "m"\n\n${GOOD_PERSON}\n${GOOD_FLOW}\n${bad}`);
      const result = await cli(home, ['fleet', 'apply', '-f', file]);
      expect(result.code, bad).not.toBe(0);
      expect(result.stdout, bad).toMatch(/error|line \d+/);
      await untouched(home, before);
    }
  });

  it('refuses a person whose name is retired, and writes nothing', async () => {
    const home = await colony();
    await ok(home, ['create', 'person', 'old', '--lane', 'claude-code/haiku', '--everywhere']);
    await ok(home, ['retire', 'person', 'old']);
    const before = await state(home);
    const file = path.join(tempDir(), 'retired.toml');
    writeFileSync(
      file,
      `name = "r"\n\n${GOOD_PERSON}\n[[person]]\nname = "old"\nlane = "claude-code/haiku"\n`,
    );
    const result = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toMatch(/old.*retired|retired.*old/);
    expect(await state(home)).toEqual(before);
    expect(existsSync(path.join(home, 'persons', 'newbie'))).toBe(false);
  });

  it('refuses settings that fail the schema once merged, and writes nothing', async () => {
    const home = await colony();
    const before = await state(home);
    const settings = readFileSync(path.join(home, SETTINGS_FILE), 'utf8');
    const file = path.join(tempDir(), 'settings.toml');
    writeFileSync(
      file,
      `name = "s"\n\n${GOOD_PERSON}\n[settings.daemon]\ncycle_seconds = "often"\n`,
    );
    const result = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toMatch(/settings/);
    expect(readFileSync(path.join(home, SETTINGS_FILE), 'utf8')).toBe(settings);
    expect(await state(home)).toEqual(before);
  });

  it('refuses a TOML syntax error with its line, and writes nothing', async () => {
    const home = await colony();
    const before = await state(home);
    const file = path.join(tempDir(), 'syntax.toml');
    writeFileSync(file, `name = "m"\n\n${GOOD_PERSON}\n[[flow]\nname = "x"\n`);
    const result = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/line \d+/);
    expect(await state(home)).toEqual(before);
  });

  // A failed move can't be provoked through the command: a clashing path (e.g. a directory where a
  // flow file goes) is read in the check phase and fails there, before anything is staged.
  it.todo('puts the files back when a move fails, and says the ledger rows stand');

  it('a directory where a flow file goes fails the check phase with an error, not a raw crash', async () => {
    const home = await colony();
    mkdirSync(path.join(home, 'flows', 'fine.toml'), { recursive: true });
    const file = path.join(tempDir(), 'clash.toml');
    writeFileSync(file, `name = "clash"\n\n${GOOD_PERSON}\n${GOOD_FLOW}`);
    const result = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(result.code).not.toBe(0);
    expect(existsSync(path.join(home, 'persons', 'newbie'))).toBe(false);
    expect((await state(home)).stage).toEqual([]);
    expect((await state(home)).agents).toEqual([]);
  });
});

describe('a `[[rule]]` section is refused for now (P24 question 2)', () => {
  const SOURCE =
    'name = "r"\n\n[[person]]\nname = "newbie"\nlane = "claude-code/haiku"\neverywhere = true\n\n[[rule]]\nwhen = "x"\n';

  it.each([['--dry-run'], ['']])(
    'says rules come with a later version, with line and fix (%s)',
    async (flag) => {
      const home = await colony();
      const before = await state(home);
      const file = path.join(tempDir(), 'rule.toml');
      writeFileSync(file, SOURCE);
      const result = await cli(home, ['fleet', 'apply', '-f', file, ...(flag ? [flag] : [])]);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toMatch(/rules come with a later version/);
      expect(result.stdout).toContain(
        `line ${SOURCE.split('\n').findIndex((one) => one === '[[rule]]') + 1}`,
      );
      expect(result.stdout).toMatch(/remove the `\[\[rule\]\]` section/);
      // The valid person in the same file is not written either.
      expect(await state(home)).toEqual(before);
    },
  );
});

describe('procedures live in persons/<name>/procedures/ and old flows/ folders still work (P24 point 14)', () => {
  const LANE = { name: 'claude-code/haiku', vendor: 'anthropic' };

  async function contextOf(home: string, person: string) {
    const ledger = await core(home);
    try {
      return await buildContext(ledger, {
        home,
        agent: { kind: 'person', name: person },
        brief: 'THE-BRIEF',
        lane: LANE,
        instructionFiles: await declaredInstructionFiles(new PartsLoader({ home })),
      });
    } finally {
      await ledger.close();
    }
  }

  it('`create person` makes procedures/, not flows/', async () => {
    const home = await colony();
    await ok(home, ['create', 'person', 'x', '--lane', 'claude-code/haiku', '--everywhere']);
    expect(existsSync(path.join(home, 'persons', 'x', 'procedures'))).toBe(true);
    expect(existsSync(path.join(home, 'persons', 'x', 'flows'))).toBe(false);
  });

  it('lists a procedure from procedures/ and from an older flows/ folder', async () => {
    const home = await colony();
    await ok(home, ['create', 'person', 'x', '--lane', 'claude-code/haiku', '--everywhere']);
    mkdirSync(path.join(home, 'persons', 'x', 'flows'), { recursive: true });
    writeFileSync(
      path.join(home, 'persons', 'x', 'flows', 'deploy.md'),
      '\nDeploy the site\nSTEPS\n',
    );
    writeFileSync(path.join(home, 'persons', 'x', 'procedures', 'release.md'), 'Cut a release\n');
    const context = await contextOf(home, 'x');
    expect(context.notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'persons/x/procedures/release.md',
          title: 'Cut a release',
        }),
        expect.objectContaining({ path: 'persons/x/flows/deploy.md', title: 'Deploy the site' }),
      ]),
    );
    expect(context.text).toContain('persons/x/flows/deploy.md: Deploy the site (procedure');
    expect(context.text).toContain('persons/x/procedures/release.md: Cut a release (procedure');
  });

  it('doctor notes an older flows/ folder with the one move that fixes it, and nothing for procedures/', async () => {
    const home = await colony();
    await ok(home, ['create', 'person', 'x', '--lane', 'claude-code/haiku', '--everywhere']);
    expect(await ok(home, ['doctor', '--verbose'])).not.toMatch(/holds procedures/);
    mkdirSync(path.join(home, 'persons', 'x', 'flows'), { recursive: true });
    writeFileSync(path.join(home, 'persons', 'x', 'flows', 'deploy.md'), 'Deploy\n');
    const out = await ok(home, ['doctor', '--verbose']);
    expect(out).toMatch(
      /info\s+persons\/x\/flows\/ holds procedures: move it to persons\/x\/procedures\//,
    );
  });
});
