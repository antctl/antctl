// Stopping a process with everything it started (ADR-0020): `taskkill /T /F` on Windows; on macOS
// and Linux its process group when it leads one, else the process itself.
import { execFile } from 'node:child_process';

export function killTree(pid: number, options: { group?: boolean } = {}): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () =>
        resolve(),
      );
      return;
    }
    try {
      process.kill(options.group ? -pid : pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    resolve();
  });
}
