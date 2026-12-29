// A fake interactive program for the terminal host's tests (P12 phase 1): it draws a screen with
// cursor moves (a title on the first row, a status line on the last), prints a prompt, echoes each
// key typed in raw mode, answers each line, and says its size when the terminal is resized.
// `exit <n>` ends it with code n. With an argument, it prints that many numbered lines first (for
// scrollback). Nothing can type into the host's terminals, which are for watching only, so with
// `--follow <file>` it also reads what is added to that file as typed.
import { readFileSync } from 'node:fs';

const out = (text) => process.stdout.write(text);
const size = () => `${process.stdout.columns}x${process.stdout.rows}`;
let lines = 0;

function status(text) {
  // Save the cursor, draw on the last row, and go back.
  out(`\x1b7\x1b[${process.stdout.rows};1H\x1b[2K[status] ${text}\x1b8`);
}

const follow = process.argv.indexOf('--follow');
const before = follow === 2 ? 0 : Number(process.argv[2] ?? 0);
for (let i = 1; i <= before; i++) out(`line ${i}\r\n`);
out('\x1b[H\x1b[2J');
out('\x1b[1;1H\x1b[1mfake screen\x1b[0m');
out('\x1b[3;1H');
status(`ready ${size()}`);
out('> ');

process.stdout.on('resize', () => status(`size ${size()}`));
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
let line = '';
function typed(data) {
  for (const key of data) {
    if (key === '\r' || key === '\n') {
      lines++;
      out(`\r\nyou said: ${line}\r\n`);
      const exit = /^exit (\d+)$/.exec(line);
      if (exit) {
        process.exitCode = Number(exit[1]);
        process.stdin.pause();
        process.stdin.setRawMode?.(false);
        // Let the last output reach the terminal first.
        setTimeout(() => process.exit(Number(exit[1])), 50);
        return;
      }
      line = '';
      status(`${lines} line(s) ${size()}`);
      out('> ');
    } else if (key === '\x7f' || key === '\b') {
      if (line.length > 0) {
        line = line.slice(0, -1);
        out('\b \b');
      }
    } else if (key >= ' ') {
      line += key;
      out(key);
    }
  }
}

process.stdin.on('data', typed);

if (follow > 1) {
  const file = process.argv[follow + 1];
  let read = 0;
  setInterval(() => {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return; // Nothing written yet.
    }
    if (text.length <= read) return;
    const added = text.slice(read);
    read = text.length;
    typed(added);
  }, 50);
}
