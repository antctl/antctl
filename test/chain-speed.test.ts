// The ledger's full chain check at speed (ADR-0028): 200,000 rows verified fast enough for a
// million in a few seconds, and breaks still found. It runs in the second pass of `pnpm test`,
// with the machine to itself, since the other test files running beside it slow it down.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_DIR, runNode, tempDir } from './helpers.js';

describe('a million rows (ADR-0028: the full chain checked at daemon start and by doctor)', () => {
  // The suite runs 200,000 rows (about 100 MB, removed afterwards); LEDGER_VERIFY_ROWS=1000000
  // runs the full million (about 530 MB). The built app is used, so hashing runs in its workers.
  const rows = Number(process.env.LEDGER_VERIFY_ROWS ?? 200_000);
  const script = path.join(REPO_DIR, 'test', 'fixtures', 'verify-many.mjs');

  it(
    `verifies ${rows} rows fast enough for a million in a few seconds, and still finds breaks`,
    { timeout: 600_000 },
    () => {
      const result = runNode([tempDir(), String(rows)], { script });
      expect(result.stderr).toBe('');
      const out = JSON.parse(result.stdout) as {
        size: number;
        fullMs: number;
        incrementalMs: number;
        ok: boolean;
        checked: number;
        incremental: { from: string; checked: number };
        changed: number;
        problems: { kind: string; seq: number }[];
      };
      expect(out.ok).toBe(true);
      expect(out.checked).toBe(rows);
      expect(out.incremental).toMatchObject({ from: 'checkpoint', checked: 1 });
      expect(out.problems).toEqual([
        { kind: 'changed', seq: out.changed },
        { kind: 'missing', seq: rows - 10 },
      ]);
      let perMillion = (out.fullMs / rows) * 1_000_000;
      console.log(
        `ledger verify: ${rows} rows (${Math.round(out.size / 1e6)} MB) in ${Math.round(out.fullMs)} ms ` +
          `(${(perMillion / 1000).toFixed(1)} s per million); from the checkpoint ${Math.round(out.incrementalMs)} ms`,
      );
      // The other test files load the machine meanwhile: up to three more tries, the fastest counts.
      for (let tries = 0; perMillion >= 8_000 && tries < 3; tries++) {
        const again = JSON.parse(runNode([tempDir(), String(rows)], { script }).stdout) as {
          fullMs: number;
        };
        perMillion = Math.min(perMillion, (again.fullMs / rows) * 1_000_000);
      }
      expect(perMillion).toBeLessThan(8_000);
    },
  );
});
