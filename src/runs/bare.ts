// A bare lane writes no memory (FR-09.20, P06 phase 6): a change a bare run made in a person's
// folder is refused. Its content from before is written back and recorded as an undo of that
// change by the harness, and the refusal is a `run.write-refused` row with the run and the paths.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_FOLDERS } from '../agents/files.js';
import { writeTextFile } from '../files/write.js';
import { readVersion } from '../history/recorder.js';
import { LEASES, WORK_EVENTS, type Ledger, type RecordedFile } from '../ledger/ledger.js';

/** True when `file` (forward slashes, from your colony) is inside a person's folder. */
export function inPersonFolder(file: string): boolean {
  return file.startsWith(`${AGENT_FOLDERS.person}/`);
}

/**
 * Undoes the changes in `recorded` that `run` made in a person's folder; returns the paths
 * written back.
 */
export async function refuseWrites(
  ledger: Ledger,
  home: string,
  run: string,
  recorded: readonly RecordedFile[],
): Promise<string[]> {
  const mine = recorded.filter((file) => {
    const runs = (file.row.body as { runs?: unknown }).runs;
    return inPersonFolder(file.path) && Array.isArray(runs) && runs.includes(run);
  });
  if (mine.length === 0) return [];
  const lease = await ledger.takeLease(LEASES.fileHistory);
  if (!lease.taken) return [];
  const undone: string[] = [];
  try {
    for (const file of mine) {
      const body = file.row.body as { previous?: unknown; change?: unknown };
      const abs = path.join(home, ...file.path.split('/'));
      const previous =
        typeof body.previous === 'string' ? await ledger.getBlob(body.previous) : undefined;
      if (file.change === 'created') await rm(abs, { force: true });
      else if (typeof previous === 'string') await writeTextFile(abs, previous);
      else continue;
      const now = await readVersion(abs);
      await ledger.recordFiles([
        {
          path: file.path,
          hash: now?.hash ?? null,
          text: now?.text ?? null,
          stat: now?.stat ?? null,
          undoOf: file.row.seq,
        },
      ]);
      undone.push(file.path);
    }
  } finally {
    await ledger.releaseLease(LEASES.fileHistory);
  }
  if (undone.length > 0) {
    await ledger.append({
      type: WORK_EVENTS.writeRefused,
      body: { run, files: undone, why: 'a bare lane writes nothing in a person folder' },
    });
  }
  return undone;
}
