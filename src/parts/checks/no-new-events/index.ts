// The built-in `no-new-events` check (FR-14.11, ADR-0026; P11 point 0.17): `skip_if =
// "no-new-events"` holds while no history row was written since the process's last firing, other
// than its own runs' rows and the harness's bookkeeping. It runs in the modification host like any
// check, with no model and no ledger: the daemon counts the rows and hands it the count as `events`.

/** What a check gets from the daemon. */
interface CheckInput {
  args: Record<string, unknown>;
  state: unknown;
  /** The rows since the process's last firing: none fired yet is `since: null`. */
  events?: { since: string | null; count: number; types: string[] };
}

export function check(input: CheckInput): { skip: boolean; why: string } {
  const events = input.events;
  if (!events) return { skip: false, why: "the background helper didn't say what's new; it runs" };
  if (events.since === null) return { skip: false, why: "it hasn't fired before" };
  if (events.count === 0) {
    return { skip: true, why: `nothing new in the ledger since its last firing (${events.since})` };
  }
  const types = events.types.slice(0, 3).join(', ');
  return {
    skip: false,
    why: `${events.count} new row(s) since its last firing${types ? `, e.g. ${types}` : ''}`,
  };
}
