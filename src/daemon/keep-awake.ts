// Keeps the computer from going to sleep while a job of the backlog can run (P55, `[later]
// keep_awake`, off by default), on mains power only. One small program of the system does it, for as
// long as the background helper lives: Windows, a PowerShell that asks the system each minute; macOS,
// `caffeinate`; Linux, `systemd-inhibit`. It keeps the screen free to turn off.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { systemProgram } from '../proc/system-program.js';
import type { PoolView } from '../quota/windows.js';

/** A job that waits for quota counts when a plan gets room within this time: the night's work. */
const SOON_MS = 12 * 3_600_000;

/** Asks Windows to stay awake while on mains power, until the program `$owner` is gone. */
const windowsScript = (owner: number): string =>
  [
    'Add-Type -AssemblyName System.Windows.Forms',
    `$p = Add-Type -PassThru -Name Power -Namespace Awake -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'`,
    `while (Get-Process -Id ${owner} -ErrorAction SilentlyContinue) {`,
    "  $on = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Online'",
    "  $f = if ($on) { '0x80000001' } else { '0x80000000' }",
    '  [void]$p::SetThreadExecutionState([uint32]$f)',
    '  Start-Sleep -Seconds 60',
    '}',
  ].join('\n');

/** True on mains power, as Linux tells it; a computer with no battery is. */
function linuxOnMains(): boolean {
  const root = '/sys/class/power_supply';
  try {
    const supplies = readdirSync(root).map((name) => path.join(root, name));
    const mains = supplies.filter(
      (dir) => readFileSync(path.join(dir, 'type'), 'utf8').trim() === 'Mains',
    );
    return (
      mains.length === 0 ||
      mains.some((dir) => readFileSync(path.join(dir, 'online'), 'utf8').trim() === '1')
    );
  } catch {
    return true;
  }
}

/** The program that keeps this system awake while `owner` lives; none when there's none. */
export function awakeCommand(
  platform: NodeJS.Platform,
  owner: number,
): { program: string; args: string[] } | undefined {
  if (platform === 'win32') {
    return {
      program: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', windowsScript(owner)],
    };
  }
  // `-s` holds on mains power only.
  if (platform === 'darwin') return { program: 'caffeinate', args: ['-s', '-w', String(owner)] };
  if (platform !== 'linux' || !linuxOnMains()) return undefined;
  return {
    program: 'systemd-inhibit',
    args: ['--what=sleep:idle', '--why=backlog', 'tail', `--pid=${owner}`, '-f', '/dev/null'],
  };
}

/** Whether a job of the backlog runs, may start, or will within the night. */
export async function backlogCanRun(
  ledger: Ledger,
  views: () => Promise<Iterable<PoolView>>,
  now: number,
): Promise<boolean> {
  const { tasks } = await ledger.backlog();
  if (tasks.some((task) => task.state === 'running' || task.state === 'queued')) return true;
  if (!tasks.some((task) => task.state === 'waiting-quota')) return false;
  for (const view of await views()) {
    if (view.spare) return true;
    const full = view.windows.filter((window) => window.used * 100 >= view.threshold);
    if (full.every((one) => one.resetsAt !== null && one.resetsAt - now < SOON_MS)) return true;
  }
  return false;
}

/** The program that keeps the computer awake, started and ended as asked. */
export class KeepAwake {
  private child: ChildProcess | undefined;

  constructor(private readonly log: (line: string) => void) {}

  set(on: boolean): void {
    if (!on) {
      if (this.child) this.log('the computer may sleep again: no job for later can run');
      this.child?.kill();
      this.child = undefined;
      return;
    }
    if (this.child) return;
    const command = awakeCommand(process.platform, process.pid);
    if (!command) return;
    const child = spawn(systemProgram(command.program), command.args, {
      stdio: 'ignore',
      windowsHide: true,
    });
    this.child = child;
    this.log('keeps the computer awake while jobs for later can run (on mains power)');
    child.once('error', (error) => this.log(`can't keep the computer awake: ${error.message}`));
    child.once('exit', () => {
      if (this.child === child) this.child = undefined;
    });
    child.unref();
  }
}
