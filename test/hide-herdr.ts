import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Keeps the tests away from your real Herdr (P07 point 0.10): `runtime = "auto"` would start runs
 * in its terminals. Every folder holding an `hc` leaves the PATH the tests get, and so do the pane
 * control variables; the real `hc`, if any, is kept in ANTCTL_TEST_REAL_HC for the real-Herdr
 * tests, which run only with ANTCTL_REAL_HERDR=1 against a scratch core.
 */
export default function hideRealHerdr(): void {
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const names = process.platform === 'win32' ? ['hc.exe', 'hc.cmd', 'hc.bat'] : ['hc'];
  const dirs = (process.env[key] ?? '').split(path.delimiter);
  const kept: string[] = [];
  for (const dir of dirs) {
    const found = dir === '' ? undefined : names.find((name) => existsSync(path.join(dir, name)));
    if (found === undefined) kept.push(dir);
    else process.env.ANTCTL_TEST_REAL_HC ??= path.join(dir, found);
  }
  process.env[key] = kept.join(path.delimiter);
  for (const name of Object.keys(process.env)) {
    if (/^HC_/i.test(name)) delete process.env[name];
  }
}
