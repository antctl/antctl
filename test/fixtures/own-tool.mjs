// "quill", a made-up agent tool as a user might add with `create tool`, for the tests. It reads its
// prompt on stdin and prints only when it is done. Arguments: --data <dir> [--yolo] [--mine]
// [--model <id>] [--session-id <id> | --resume <id>] [--sleep <ms>]; an unknown one exits with 2.
// Each turn's arguments and prompt are kept as a line of `turns.jsonl` in the data folder, beside
// its sessions (`<id>.json`, the word it was told to remember).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('quill 1.2.0');
  process.exit(0);
}

const FLAGS = { '--yolo': 0, '--mine': 0, '--data': 1, '--model': 1, '--sleep': 1 };
const SESSION_FLAGS = { '--session-id': 1, '--resume': 1 };
const given = {};
for (let at = 0; at < args.length; at += 1) {
  const takes = { ...FLAGS, ...SESSION_FLAGS }[args[at]];
  if (takes === undefined) {
    console.error(`quill: unknown flag ${args[at]}`);
    process.exit(2);
  }
  given[args[at]] = takes === 0 ? true : args[(at += 1)];
}

const data = given['--data'];
const session = given['--session-id'] ?? given['--resume'];

/** Runs `antctl report …` the way an agent's shell would: through the launcher on PATH. */
function report(fields) {
  const result =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/c', 'antctl', 'report', ...fields], { encoding: 'utf8' })
      : spawnSync('antctl', ['report', ...fields], { encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`quill: the report failed: ${result.stderr ?? ''}${result.error ?? ''}`);
    process.exit(1);
  }
}

let prompt = '';
process.stdin.on('data', (chunk) => (prompt += chunk));
process.stdin.on('end', async () => {
  mkdirSync(data, { recursive: true });
  appendFileSync(path.join(data, 'turns.jsonl'), `${JSON.stringify({ args, prompt })}\n`);
  if (given['--sleep'] !== undefined) {
    await new Promise((done) => setTimeout(done, Number(given['--sleep'])));
  }
  const file = session === undefined ? undefined : path.join(data, `${session}.json`);
  const kept = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const word = /Remember this word: (\S+)/.exec(prompt)?.[1];
  if (file) writeFileSync(file, JSON.stringify({ word: word ?? kept.word }));

  if (word !== undefined) {
    console.log('ok');
    return;
  }
  const rest = ['--outputs', 'none', '--unsure', 'none'];
  if (prompt.includes('the word I asked you to remember')) {
    const summary = `check passed: ${kept.word ?? 'no word'}`;
    report(['--status', 'done', '--summary', summary, ...rest, '--next', 'none']);
  } else if (prompt.includes('report --answer')) {
    report(['--answer', 'done', '--summary', 'the step is done']);
  } else {
    report(['--status', 'done', '--summary', 'done', ...rest, '--next', 'none']);
  }
  console.log('done');
});
