// Checks each ready adapter of `create tool` against its data file, scripts/known-tools/<name>.mjs:
// the adapter is written to a temporary colony, loaded and called as antctl does, and its turns
// are run against a stand-in for the tool. It reads the built app, so build first. It never touches
// a real colony.
//
//   node scripts/check-known-tools.mjs [name…]
//   node scripts/check-known-tools.mjs --stand-ins <folder> [--mode answer|fail|logged-out] [name…]
//
// The second form writes a stand-in per tool into <folder>, to put first on PATH for
// `check --tool <name>`.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { STAND_IN, STAND_IN_SESSION } from './known-tools/stand-in.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'stand-ins': { type: 'string' }, mode: { type: 'string' } },
});
const mode = values.mode ?? 'answer';
if (!['answer', 'fail', 'logged-out'].includes(mode)) {
  console.error('--mode is answer, fail or logged-out');
  process.exit(1);
}
if (values.mode !== undefined && values['stand-ins'] === undefined) {
  console.error('--mode goes with --stand-ins <folder>');
  process.exit(1);
}

// Before anything of the app is imported: whatever it reads or writes stays in here.
const temp = mkdtempSync(path.join(tmpdir(), 'known-tools-'));
process.env.ANTCTL_HOME = temp;
delete process.env.ANTCTL_COLONY;
process.on('exit', () => rmSync(temp, { recursive: true, force: true }));

const built = (file) => import(pathToFileURL(path.join(here, '..', 'dist', file)).href);
const { READY_TOOLS } = await built('adapters/known/index.js');

const names = positionals.length > 0 ? positionals : READY_TOOLS.map((one) => one.name);
const dataFile = (name) => path.join(here, 'known-tools', `${name}.mjs`);
const dataOf = (name) => import(pathToFileURL(dataFile(name)).href);

/** A stand-in that `check --tool` finds on PATH, the way npm installs a command. */
function writeStandIn(folder, tool) {
  const data = path.join(folder, 'stand-in-data', tool.name);
  const call = JSON.stringify([tool.name, mode, data]);
  const script =
    `import(${JSON.stringify(pathToFileURL(STAND_IN).href)}).then((one) =>\n` +
    `  one.main([...${call}, ...process.argv.slice(2)]),\n);\n`;
  if (process.platform === 'win32') {
    const dir = path.join(folder, 'node_modules', tool.program);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'stand-in.js'), script);
    writeFileSync(
      path.join(folder, `${tool.program}.cmd`),
      `@SET "dp0=%~dp0"\r\n@node "%dp0%\\node_modules\\${tool.program}\\stand-in.js" %*\r\n`,
    );
  } else {
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, tool.program);
    writeFileSync(file, `#!/usr/bin/env node\n${script}`);
    chmodSync(file, 0o755);
  }
}

if (values['stand-ins'] !== undefined) {
  const folder = path.resolve(values['stand-ins']);
  for (const name of names) {
    const tool = READY_TOOLS.find((one) => one.name === name);
    if (!tool || !existsSync(dataFile(name))) {
      console.error(`${name}: no ready adapter with a data file`);
      process.exit(1);
    }
    writeStandIn(folder, tool);
    console.log(`${name}: stand-in "${tool.program}" (${mode}) in ${folder}`);
  }
  process.exit(0);
}

const { toolScaffold } = await built('adapters/scaffold.js');
const contract = await built('adapters/contract.js');
const { sampleSpec } = await built('adapters/takeover.js');
const { PartsLoader } = await built('mods/loader.js');
const { ModHost, callChecked } = await built('host/client.js');

const home = path.join(temp, 'colonies', 'main');
const host = new ModHost({ env: process.env });

/** The differences found for one tool, as lines of expected/got. */
async function check(tool) {
  if (!existsSync(dataFile(tool.name)))
    return [`no data file scripts/known-tools/${tool.name}.mjs`];
  const data = await dataOf(tool.name);
  const problems = [];
  const same = (what, expected, got) => {
    if (isDeepStrictEqual(expected, got)) return;
    problems.push(
      `${what}\n    expected: ${JSON.stringify(expected)}\n    got:      ${JSON.stringify(got)}`,
    );
  };

  const { name, program, label } = tool;
  const files = toolScaffold({ name, program, label, models: [], known: tool });
  const folder = path.join(home, 'adapters', name);
  mkdirSync(folder, { recursive: true });
  for (const file of files) writeFileSync(path.join(folder, file.path), file.content);
  const found = (await new PartsLoader({ home }).effective('adapter')).get(name);
  if (!found || found.part.layer.kind !== 'folder') return ["the written adapter doesn't load"];
  const { part } = found;
  const call = (fn, args, schema) => callChecked(host, part, fn, args, schema);

  const has = await host.functions(part);
  same(
    'required functions that are missing',
    [],
    contract.REQUIRED_FUNCTIONS.filter((fn) => !has.includes(fn)),
  );
  const detect = await call('detect', [], contract.DetectPlanSchema);
  same('program', program, detect.program.command);
  const login = detect.commands.find((one) => one.id === 'login');
  same('login check arguments', data.loginArgs, login?.args);

  const dir = path.join(temp, 'runs', name);
  mkdirSync(dir, { recursive: true });
  const base = { ...sampleSpec('default'), dir, cwd: dir, context: path.join(dir, 'context.md') };
  const texts = { contextText: 'The context.', prompt: 'The task.' };
  const message = 'The next message.';
  const session = tool.adapter.session === 'printed' ? STAND_IN_SESSION : base.uuid;
  const turnOf = (command) => ({
    args: command.args,
    stdin: command.stdin,
    env: command.env ?? {},
    files: command.files ?? [],
  });

  /** The stand-in run with a turn's command. */
  const run = (command, mode) => {
    for (const file of command.files ?? []) {
      const to = path.resolve(dir, file.path);
      mkdirSync(path.dirname(to), { recursive: true });
      writeFileSync(to, file.content);
    }
    const done = spawnSync(process.execPath, [STAND_IN, name, mode, '-', ...command.args], {
      cwd: dir,
      input: command.stdin,
      env: { ...process.env, ...command.env },
      encoding: 'utf8',
    });
    return {
      stdout: done.stdout,
      stderr: done.stderr,
      code: done.status,
      signal: done.signal,
      timedOut: false,
    };
  };

  for (const model of ['default', data.named]) {
    const spec = { ...base, ...texts, model, lane: `${name}/${model}` };
    const expected = data.turns({
      model,
      session,
      dir,
      first: `${texts.contextText}\n\n${texts.prompt}`,
      later: message,
    });
    const commands = {
      first: ['startCommand', [spec]],
      // A tool with no session gets one turn a run.
      ...(tool.adapter.session === null
        ? {}
        : { later: ['resumeCommand', [spec, session, message]] }),
      own: ['startCommand', [{ ...spec, dontAskFlags: ['--mine'] }]],
      none: ['startCommand', [{ ...spec, dontAskFlags: [] }]],
    };
    for (const [turn, [fn, args]] of Object.entries(commands)) {
      const command = await call(fn, args, contract.TurnCommandSchema);
      const at = `${turn} turn, model ${model}`;
      const got = turnOf(command);
      const want = { env: {}, files: [], ...expected[turn] };
      for (const key of ['args', 'stdin', 'env', 'files'])
        same(`${at}: ${key}`, want[key], got[key]);
      if (turn === 'first' && tool.adapter.session === 'chosen') {
        same(`${at}: session`, session, command.session);
      }
      if (turn !== 'first' && turn !== 'later') continue;
      const output = run(command, 'answer');
      same(`${at}: the stand-in takes it`, [0, ''], [output.code, output.stderr]);
      const report = await call('parseReport', [output], contract.ReportTextSchema);
      same(`${at}: answer`, 'ok', report.text);
      const parsed = await call('parseTurn', [output], contract.ParsedTurnSchema);
      same(`${at}: failure`, undefined, parsed.failure);
      const printed = tool.adapter.session === 'printed' ? session : undefined;
      same(`${at}: session it printed`, printed, parsed.session);
    }
  }

  const first = await call('startCommand', [{ ...base, ...texts }], contract.TurnCommandSchema);
  for (const [mode, expected, kind] of [
    ['fail', data.failure, 'other'],
    ['logged-out', data.loggedOut, 'login'],
  ]) {
    const parsed = await call('parseTurn', [run(first, mode)], contract.ParsedTurnSchema);
    same(`${mode}: kind`, kind, parsed.failure?.kind);
    if (!parsed.failure?.message.includes(expected.message)) {
      same(`${mode}: message holds`, expected.message, parsed.failure?.message);
    }
  }
  return problems;
}

let failed = false;
try {
  for (const name of names) {
    const tool = READY_TOOLS.find((one) => one.name === name);
    let problems;
    try {
      problems = tool ? await check(tool) : ['no ready adapter of this name'];
    } catch (error) {
      problems = [error.message];
    }
    failed ||= problems.length > 0;
    console.log(problems.length === 0 ? `${name}: ok` : `${name}: ${problems.join('\n  ')}`);
  }
} finally {
  await host.stop();
}
process.exitCode = failed ? 1 : 0;
