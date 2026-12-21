// The `antctl` launcher in `runs/<task-id>/bin/`, first on a run's PATH (ADR-0020): it starts the
// same app with the same Node that started the run, so an agent's `antctl` call reaches this
// version whether it's installed or not. A `.cmd` for Windows shells, and a shell script for Git
// Bash and the rest; neither is run by the harness itself.
import { chmodSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { COMMAND } from '../name.js';
import type { ConfigFile } from './config.js';

/** The app's entry script. */
export const BIN_ENTRY = path.join(APP_DIR, 'dist', 'bin.js');

const shQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The launcher files, relative to the task's folder. */
export function launcherFiles(node: string = process.execPath, entry = BIN_ENTRY): ConfigFile[] {
  // Git Bash reads a Windows path in single quotes as it is.
  return [
    { path: `bin/${COMMAND}.cmd`, content: `@"${node}" "${entry}" %*\r\n` },
    {
      path: `bin/${COMMAND}`,
      content: `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(entry)} "$@"\n`,
    },
  ];
}

/** Makes the shell launcher runnable (off Windows). */
export function markRunnable(binDir: string): void {
  if (process.platform !== 'win32') chmodSync(path.join(binDir, COMMAND), 0o755);
}
