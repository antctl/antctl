// Stopping a process with everything it started (ADR-0020): `taskkill /T /F` on Windows; on macOS
// and Linux its process group when it leads one, else the process itself.
import { execFile } from 'node:child_process';
import { systemProgram } from './system-program.js';

export function killTree(pid: number, options: { group?: boolean } = {}): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile(
        systemProgram('taskkill.exe'),
        ['/T', '/F', '/PID', String(pid)],
        { windowsHide: true },
        () => resolve(),
      );
      return;
    }
    const kill = (target: number): boolean => {
      try {
        process.kill(target, 'SIGKILL');
        return true;
      } catch {
        // No such process or group.
        return false;
      }
    };
    // One that leads no group (e.g. started by a shell in its own terminal) is ended itself.
    if (!options.group || !kill(-pid)) kill(pid);
    resolve();
  });
}
