// A job kept `queued` because the password store can't be read (P78): its assigner is told once,
// with a `task.password-wait` row, until it starts.
import { CREDENTIAL_EVENTS, type Ledger } from '../ledger/ledger.js';

const WAITS = 'password:waits';

export async function storeWaits(ledger: Ledger): Promise<Set<string>> {
  try {
    const saved = await ledger.cursor(WAITS);
    return new Set(saved === undefined ? [] : (JSON.parse(saved) as string[]));
  } catch {
    return new Set();
  }
}

export async function waitForStore(ledger: Ledger, task: string, why: string): Promise<void> {
  const waits = await storeWaits(ledger);
  if (waits.has(task)) return;
  await ledger.recordHarness(
    CREDENTIAL_EVENTS.wait,
    { task, why: `task waits: ${why}` },
    { tell: 'assigner', kind: 'alert' },
  );
  waits.add(task);
  await ledger.setCursor(WAITS, JSON.stringify([...waits]));
}

export async function endStoreWait(ledger: Ledger, task: string): Promise<void> {
  const waits = await storeWaits(ledger);
  if (!waits.delete(task)) return;
  await ledger.setCursor(WAITS, JSON.stringify([...waits]));
}
