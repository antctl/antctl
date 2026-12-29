// Puts text on your clipboard (P64; FR-17.56) with the system's own program, letters outside English
// kept. Over SSH that would be the other machine's clipboard, so there, and when no program works, it
// asks your terminal to copy (OSC 52), which gives no answer.
import { spawn } from 'node:child_process';
import { systemProgram } from '../proc/system-program.js';

/**
 * `copied`: it is on the clipboard. `asked`: over SSH, the terminal was asked, which it may not do.
 * `refused`: no program here could copy it, so the terminal was asked.
 */
export type Copied = 'copied' | 'asked' | 'refused';

const TIMEOUT_MS = 3000;

interface Program {
  command: string;
  args: string[];
  input: Buffer;
  env?: NodeJS.ProcessEnv;
}

function programs(text: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Program[] {
  const utf8 = Buffer.from(text, 'utf8');
  if (platform === 'win32') {
    return [{ command: 'clip.exe', args: [], input: Buffer.from(text, 'utf16le') }];
  }
  if (platform === 'darwin') {
    // Without a UTF-8 locale it takes the bytes for another alphabet.
    return [
      { command: 'pbcopy', args: [], input: utf8, env: { ...env, LC_ALL: '', LC_CTYPE: 'UTF-8' } },
    ];
  }
  return [
    ...(env.WAYLAND_DISPLAY ? [{ command: 'wl-copy', args: [], input: utf8 }] : []),
    ...(env.DISPLAY ? [{ command: 'xclip', args: ['-selection', 'clipboard'], input: utf8 }] : []),
  ];
}

/** Gives the program its text; whether it ended well. */
function run({ command, args, input, env }: Program): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(systemProgram(command), args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
        timeout: TIMEOUT_MS,
        ...(env ? { env } : {}),
      });
      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0));
      // A program that ends before it read all of it is told by how it ended.
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    } catch {
      resolve(false);
    }
  });
}

/** Copies `text`; `write` reaches your terminal. */
export async function copyText(
  text: string,
  write: (text: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<Copied> {
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
  for (const program of remote ? [] : programs(text, platform, env)) {
    if (await run(program)) return 'copied';
  }
  write(`\u001b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\u0007`);
  return remote ? 'asked' : 'refused';
}

/** What the UI says after it copied `text`. */
export function copiedText(text: string, how: Copied): string {
  const lines = text.split('\n').length;
  const what = lines > 1 ? `${lines} lines` : /\s/.test(text) ? '1 line' : '1 word';
  if (how === 'copied') return `Copied ${what}`;
  return `${how === 'asked' ? 'Asked' : 'No clipboard: asked'} your terminal to copy ${what}`;
}
