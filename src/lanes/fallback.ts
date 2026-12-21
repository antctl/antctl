// Another vendor only when allowed (FR-13.20, R05 decision 3, B2): a task never moves to another
// vendor's lane on its own unless switching vendors is allowed for it: for one task (`assign
// --fallback`), for a person (`fallback_any_vendor` in its `person.toml`), or for everything (the
// same key under `[runs]` in antctl.toml, false by default); the task's wins, then the person's,
// then the setting. A lane named in `fallback_lanes` counts as allowed. With no allowed lane left
// the task waits in `waiting-quota` and says why, and how to allow another vendor (FR-13.12).
import { COMMAND, SETTINGS_FILE } from '../name.js';

/** Whether switching vendors is allowed: the task's, else the person's, else the setting's. */
export function anyVendorOf(
  task: boolean | undefined,
  person: boolean | undefined,
  setting: boolean | undefined,
): boolean {
  return task ?? person ?? setting ?? false;
}

/** What a waiting task adds when another vendor has a lane it could use (FR-13.12). */
export const ANY_VENDOR_HINT = `another vendor has a ready lane, but switching vendors isn't allowed for this task (allow it with \`${COMMAND} assign --fallback\` for a task, or \`fallback_any_vendor = true\` in a person.toml or under [runs] in ${SETTINGS_FILE})`;
