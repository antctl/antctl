// Opens a file in this computer's usual program (P93). A job's file is written by an agent, so one that
// could run as a program is never opened: its folder is shown instead.
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { systemProgram } from '../proc/env.js';

/** What opens to be read or looked at. Everything else may run when it is opened. */
const SAFE = new Set(
  (
    'txt md markdown rst log csv tsv json yaml yml toml xml html htm css ics ' +
    'pdf rtf docx xlsx pptx odt ods odp epub ' +
    'png jpg jpeg gif webp bmp svg avif tif tiff mp3 wav ogg flac m4a mp4 webm mov mkv'
  ).split(' '),
);

const TIMEOUT_MS = 20_000;
/** The path reaches the program in its environment, so nothing in a name is read as a command. */
const PATH_ENV = 'UI_OPEN_PATH';

function start(target: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const [command, args]: [string, string[]] =
    process.platform === 'win32'
      ? [
          systemProgram('powershell.exe'),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Invoke-Item -LiteralPath $env:${PATH_ENV}`,
          ],
        ]
      : process.platform === 'darwin'
        ? ['open', [target]]
        : ['xdg-open', [target]];
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, {
        stdio: 'ignore',
        windowsHide: true,
        timeout: TIMEOUT_MS,
        env: { ...env, [PATH_ENV]: target },
      });
      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

/** Opens `file`, or its folder when it could run; what the UI says about it. */
export async function openFile(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const name = path.basename(file);
  let real: string;
  let folder: boolean;
  try {
    real = realpathSync(file);
    folder = statSync(real).isDirectory();
  } catch {
    return `${name} isn't there any more: ${file}`;
  }
  // Over SSH the program would open on the other machine's screen.
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return `It is at ${file}`;
  const safe = folder || SAFE.has(path.extname(real).slice(1).toLowerCase());
  const target = safe ? real : path.dirname(real);
  if (!(await start(target, env))) return `Couldn't open it; it is at ${file}`;
  return safe
    ? `Opened ${name}`
    : `Opened the folder of ${name}: a file that could run isn't opened itself`;
}
