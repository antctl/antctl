// A fake agent tool for the flow-step tests (P26, P27): it reads its prompt on stdin and replies with
// the next text of a script, so a test decides what each turn of a step says. No model, no network.
// Arguments as test/fixtures/fake-tool.mjs gets them: --model <mode> --session <id> [--resume]
// --sessions <dir>. The script is `flow-script.json` beside the sessions' folder: an array of
// replies, each a string or { text, touch: [[file, text], ...] } (files written in its working
// folder); `flow-count` beside it counts the turns served. Every prompt is kept in
// `fake-inputs/<session>.jsonl` as { resumed, input }, for the tests to read. With no reply left it
// says "done." (no answer line).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
if (args[0] === '--version') {
  console.log('fake-tool 1.0.0');
  process.exit(0);
}
if (args[0] === '--usage') process.exit(0);

const session = arg('--session') ?? 'fake-session-0000';
const resumed = args.includes('--resume');
const sessions = arg('--sessions');
const base = sessions ? path.dirname(sessions) : process.cwd();
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

let input = '';
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  if (sessions) {
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(sessions, `${session}.json`), JSON.stringify({ session }));
    const inputs = path.join(base, 'fake-inputs');
    mkdirSync(inputs, { recursive: true });
    appendFileSync(
      path.join(inputs, `${session}.jsonl`),
      `${JSON.stringify({ resumed, input, cwd: process.cwd() })}\n`,
    );
  }
  const scriptFile = path.join(base, 'flow-script.json');
  const countFile = path.join(base, 'flow-count');
  const script = existsSync(scriptFile) ? JSON.parse(readFileSync(scriptFile, 'utf8')) : [];
  const at = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0;
  writeFileSync(countFile, String(at + 1));
  const reply = script[at] ?? 'done.';
  const { text, touch } = typeof reply === 'string' ? { text: reply, touch: [] } : reply;
  emit({ type: 'session', id: session });
  for (const [file, content] of touch ?? []) {
    mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
    writeFileSync(path.join(process.cwd(), file), content);
  }
  emit({ type: 'usage', input: input.length, output: 7 });
  emit({ type: 'final', text });
});
