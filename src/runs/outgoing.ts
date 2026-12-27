// The stored passwords in what is about to be sent to a model (P78): read before anything goes, and
// when the store can't be read, nothing goes. Only stored values are looked for, so a brief that
// shows an example key arrives as written.
import type { CredentialValues } from '../credentials/values.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { HiddenValue } from '../redact/patterns.js';

/**
 * What to hide in text for a model, or why it can't be told. With no serving process's values
 * (`values`), what the command read for its own writes.
 */
export async function storedForSending(
  values: CredentialValues | undefined,
  ledger: Ledger,
): Promise<{ hidden: readonly HiddenValue[] } | { why: string }> {
  if (!values) return { hidden: ledger.hiddenValues() };
  const why = await values.problem();
  return why === undefined ? { hidden: values.stored() } : { why };
}

/** Why a job waits, and what to do about it. */
export const storeWaitWhy = (why: string): string =>
  `your stored passwords can't be read (${why}), so they can't be hidden and nothing is sent to a model; unlock the password store (\`${COMMAND} doctor\` checks it): it is tried again by itself within 5 minutes`;
