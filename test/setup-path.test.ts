// FR-14.20 (setup never in a project): a file of setup is read only from the colony, the nest, the
// app's examples or a temporary folder, and `fleet save -o` writes only there. A path in a project's
// folder is refused (exit 3, nothing written) with the way to give it through stdin or the command's
// text options. Covers `fleet apply -f`, `fleet save -o`, a flow's `-f` and `create person --files`,
// each in a test of its own. The tests' own folders are in the system's temporary folder, which
// setup may be read from, so each file moves its temporary folder to a root of its own and keeps the
// project's folder beside it, outside every folder setup may come from. No test calls a model or the
// network.
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { noStore } from './fake-store.js';
import { core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder, type CliResult } from './work-helpers.js';

/** The system's temporary folder, before a test points the temporary folder elsewhere. */
const SYSTEM_TEMP = tmpdir();
/** What `os.tmpdir()` reads: each is pointed at this file's temporary folder. */
const TEMP_VARS = ['TEMP', 'TMP', 'TMPDIR'] as const;

const LANE = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
`;

const TEAM = `name = "team"

[[person]]
name = "cy"
lane = "claude-code/haiku"
everywhere = true
`;

const CHECK = `name = "read-log"

[[step]]
id = "read-log"
who = "claude-code/haiku"
does = "Read the log."
tools = "none"
answers = ["ok"]
next = { ok = "end" }
`;

let root = '';
let project = '';
const saved = new Map<string, string | undefined>();

beforeAll(() => {
  root = mkdtempSync(path.join(SYSTEM_TEMP, 'setup-path-'));
  project = path.join(root, 'project');
  mkdirSync(project);
  const temp = path.join(root, 'temp');
  mkdirSync(temp);
  for (const name of TEMP_VARS) {
    saved.set(name, process.env[name]);
    process.env[name] = temp;
  }
});

afterAll(() => {
  for (const name of TEMP_VARS) {
    const was = saved.get(name);
    if (was === undefined) delete process.env[name];
    else process.env[name] = was;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A colony with the lane the setup uses. */
async function colony(): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANE);
  return home;
}

/** Every file under `dir` with its bytes, by its path from `dir`: what a refused command leaves as it was. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = readFileSync(file).toString('base64');
  }
  return out;
}

/** The names of the persons and processes in the colony's ledger. */
async function agentNames(home: string): Promise<string[]> {
  const ledger = await core(home);
  try {
    return (await ledger.agents()).map((agent) => agent.name).sort();
  } finally {
    await ledger.close();
  }
}

/** `antctl <argv>` in this process, with `stdin` as its standard input (as `cli` runs it). */
async function withStdin(home: string, argv: string[], stdin: string): Promise<CliResult> {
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
  return { code: code ?? 0, stdout, stderr };
}

describe('setup is never read from or written into a project folder (FR-14.20)', () => {
  it('fleet apply -f refuses a project folder, exit 3, and writes nothing; the same text from stdin applies', async () => {
    const home = await colony();
    const file = path.join(project, 'team.toml');
    writeFileSync(file, TEAM);
    const before = snapshot(home);

    const refused = await cli(home, ['fleet', 'apply', '-f', file]);
    expect(refused.code, refused.stdout + refused.stderr).toBe(3);
    expect(refused.stderr).toMatch(/doesn't read its setup from/);
    expect(refused.stderr).toContain('-f -');
    expect(snapshot(home)).toEqual(before);
    expect(await agentNames(home)).toEqual([]);

    const applied = await withStdin(home, ['fleet', 'apply', '-f', '-'], TEAM);
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    expect(applied.stdout).toMatch(/added person cy/);
    expect(await agentNames(home)).toEqual(['cy']);
  }, 60_000);

  it('fleet save -o refuses a project folder, exit 3, and writes nothing; -o - prints the fleet', async () => {
    const home = await colony();
    await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    const out = path.join(project, 'team.toml');
    const before = snapshot(project);

    const refused = await cli(home, ['fleet', 'save', 'team', '-o', out]);
    expect(refused.code, refused.stdout + refused.stderr).toBe(3);
    expect(refused.stderr).toMatch(/doesn't write its setup to/);
    expect(snapshot(project)).toEqual(before);
    expect(existsSync(path.join(home, 'fleets', 'team.toml'))).toBe(false);

    const printed = await cli(home, ['fleet', 'save', 'team', '-o', '-']);
    expect(printed.code, printed.stdout + printed.stderr).toBe(0);
    expect(printed.stdout).toMatch(/^name = "team"$/m);
    expect(printed.stdout).toMatch(/^name = "ana"$/m);
    expect(snapshot(project)).toEqual(before);
    expect(existsSync(path.join(home, 'fleets', 'team.toml'))).toBe(false);

    // A temporary folder is where `-o` may write.
    const kept = path.join(tempDir(), 'team.toml');
    await ok(home, ['fleet', 'save', 'team', '-o', kept]);
    expect(existsSync(kept)).toBe(true);
  }, 60_000);

  it("a flow's -f refuses a project folder, exit 3, and writes nothing; the same text from stdin checks", async () => {
    const home = await colony();
    const file = path.join(project, 'check.toml');
    writeFileSync(file, CHECK);
    const before = snapshot(home);

    const refused = await cli(home, ['flow', 'check', '-f', file]);
    expect(refused.code, refused.stdout + refused.stderr).toBe(3);
    expect(refused.stderr).toMatch(/doesn't read its setup from/);
    expect(refused.stderr).toContain('-f -');
    expect(snapshot(home)).toEqual(before);

    const checked = await withStdin(home, ['flow', 'check', '-f', '-'], CHECK);
    expect(checked.code, checked.stdout + checked.stderr).toBe(0);
    expect(snapshot(home)).toEqual(before);
  }, 60_000);

  it('create person --files refuses a project folder, exit 3, and creates nothing; a copy in a temporary folder is copied', async () => {
    const home = await colony();
    const files = path.join(project, 'pat');
    mkdirSync(files);
    writeFileSync(path.join(files, 'person.md'), '# Pat\n');

    const refused = await cli(home, [
      'create',
      'person',
      'pat',
      '--lane',
      'claude-code/haiku',
      '--files',
      files,
    ]);
    expect(refused.code, refused.stdout + refused.stderr).toBe(3);
    expect(refused.stderr).toMatch(/doesn't read its setup from/);
    expect(await agentNames(home)).toEqual([]);
    expect(existsSync(path.join(home, 'persons', 'pat'))).toBe(false);
    expect(readdirSync(files)).toEqual(['person.md']);

    const copy = path.join(tempDir(), 'pat');
    cpSync(files, copy, { recursive: true });
    await ok(home, ['create', 'person', 'pat', '--lane', 'claude-code/haiku', '--files', copy]);
    expect(await agentNames(home)).toEqual(['pat']);
  }, 60_000);
});
