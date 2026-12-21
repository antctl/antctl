// Doctor's stores check (FR-06.06, FR-15.12, ADR-0013 §5; P08 point 0.9): a project's shared store
// (`work/<project>/_deps/<tool>/`) whose folder is on another drive from `work/` still works, but a
// tool can't hard-link from it and copies instead, so every worktree costs full disk. Changes nothing.
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Finding } from './doctor.js';

/** The device a folder's real path is on. */
function deviceOf(dir: string): number | bigint {
  return statSync(realpathSync(dir), { bigint: true }).dev;
}

/** One warning per store on another drive from `work/`; none when all share it. */
export function checkStores(
  home: string,
  devOf: (dir: string) => number | bigint = deviceOf,
): Finding[] {
  const work = path.join(home, 'work');
  if (!existsSync(work)) return [];
  const findings: Finding[] = [];
  let workDev: number | bigint;
  try {
    workDev = devOf(work);
  } catch {
    return [];
  }
  for (const project of readdirSync(work, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const deps = path.join(work, project.name, '_deps');
    if (!existsSync(deps)) continue;
    for (const store of readdirSync(deps)) {
      const dir = path.join(deps, store);
      try {
        if (devOf(dir) === workDev) continue;
      } catch {
        continue;
      }
      findings.push({
        check: 'stores',
        level: 'warning',
        message: `the shared store ${path.relative(home, dir)} is on another drive from work/: its tool copies instead of linking, so each worktree takes its full size`,
        fix: `move it back under ${work}, or keep your colony on the drive the store is on`,
      });
    }
  }
  return findings;
}
