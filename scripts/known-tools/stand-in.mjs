// One stand-in for every known tool, led by its data file (<tool>.mjs beside this one): it takes
// the tool's flags, prints what the tool's docs say it prints, and in a `check --tool` run
// remembers the word per session and hands in the report on the second turn.
//
//   node stand-in.mjs <tool> <answer|fail|logged-out> <data folder|-> [the tool's arguments]
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The session id a printing tool's stand-in makes when it keeps no data. */
export const STAND_IN_SESSION = 'stand-in-session';

function stop(code, stderr, stdout = '') {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}

/** Runs `antctl report …` the way an agent's shell would: through the launcher on PATH. */
function report(fields) {
  const result =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/c', 'antctl', 'report', ...fields], { encoding: 'utf8' })
      : spawnSync('antctl', ['report', ...fields], { encoding: 'utf8' });
  return result.status === 0 ? undefined : `${result.stderr ?? ''}${result.error ?? ''}`;
}

/** The values of the known flags; a string says what isn't known. */
function parse(spec, args) {
  const words = spec.subcommand ?? [];
  if (words.some((word, i) => args[i] !== word)) return `it starts with "${words.join(' ')}"`;
  const given = {};
  for (let at = words.length; at < args.length; at += 1) {
    const equals = args[at].startsWith('--') ? args[at].indexOf('=') : -1;
    const flag = equals < 0 ? args[at] : args[at].slice(0, equals);
    const takes = spec.flags[flag];
    if (takes === undefined) return `unknown flag ${args[at]}`;
    const values = equals < 0 ? args.slice(at + 1, at + 1 + takes) : [args[at].slice(equals + 1)];
    if (values.length < takes) return `${flag} takes ${takes} value(s)`;
    given[flag] = values[0] ?? true;
    if (equals < 0) at += takes;
  }
  return given;
}

export async function main([tool, mode, data, ...args]) {
  const spec = await import(new URL(`./${tool}.mjs`, import.meta.url).href);
  if (args[0] === '--version') return console.log(`${tool} 1.0.0`);
  const loginCheck = spec.loginArgs?.join('\n') === args.join('\n');
  if (loginCheck && mode !== 'logged-out') return console.log('logged in');
  const given = loginCheck ? {} : parse(spec, args);
  if (typeof given === 'string') return stop(2, `${tool}: ${given}\n`);

  let prompt = '';
  if (!loginCheck) {
    if (spec.promptFrom === 'stdin') {
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) prompt += chunk;
    } else {
      prompt = readFileSync(given[spec.promptFrom.flag], 'utf8');
    }
  }
  if (mode !== 'answer') {
    const { stdout, stderr, code } = mode === 'fail' ? spec.failure : spec.loggedOut;
    return stop(code, stderr, stdout);
  }
  if (prompt === '') return stop(2, `${tool}: no prompt\n`);

  const flag = spec.sessionFlags.find((one) => given[one] !== undefined);
  const session = flag ? given[flag] : data === '-' ? STAND_IN_SESSION : randomUUID();
  const file = data === '-' ? undefined : path.join(data, `${session}.json`);
  const kept = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const word = /Remember this word: (\S+)/.exec(prompt)?.[1] ?? kept.word;
  if (file) {
    mkdirSync(data, { recursive: true });
    writeFileSync(file, JSON.stringify({ word }));
  }
  let text = 'ok';
  if (prompt.includes('the word I asked you to remember')) {
    const summary = `check passed: ${word ?? 'no word'}`;
    const rest = ['--outputs', 'none', '--unsure', 'none', '--next', 'none'];
    const failed = report(['--status', 'done', '--summary', summary, ...rest]);
    if (failed !== undefined) return stop(1, `${tool}: the report failed: ${failed}\n`);
    text = 'done';
  }
  process.stdout.write(spec.answer(text, session));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2));
}

export const STAND_IN = fileURLToPath(import.meta.url);
