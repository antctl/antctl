// With no background helper, nobody ends a session whose terminal was closed and whose process
// number another program has since got, so `here` and `status` look for themselves.
import { daemonAlive } from '../daemon/alive.js';
import type { Ledger } from '../ledger/ledger.js';
import { inScope, learnStarts, pidAlive, scopeOf } from '../sessions/outside.js';

/**
 * Reads when the processes of the sessions of `folder`'s project started, when no background helper
 * runs. It asks nothing when none of their process numbers runs.
 */
export async function learnWithoutHelper(
  home: string,
  ledger: Ledger,
  folder: string,
): Promise<void> {
  const scope = await scopeOf(ledger, folder);
  const listed = (await ledger.sessions({ live: true })).filter((one) =>
    inScope(scope, one.folder),
  );
  if (!listed.some((one) => one.pid !== null && pidAlive(one.pid))) return;
  if ((await daemonAlive(home, ledger)).alive) return;
  await learnStarts(listed);
}
