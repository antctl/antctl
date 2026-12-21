// The kinds of part that can be added or overridden (FR-04.06, ADR-0004, ADR-0005). Each kind has a
// folder (in your colony, in a project's `mods/`, and in the app's built-in parts) and a manifest
// file named after it.

export const KINDS = [
  'ability',
  'adapter',
  'trigger',
  'command',
  'output-type',
  'hook',
  'front-door',
  'check',
] as const;

export type Kind = (typeof KINDS)[number];

/** The folder each kind's parts live in, one `<name>/` folder per part. */
export const KIND_FOLDERS: Readonly<Record<Kind, string>> = {
  ability: 'abilities',
  adapter: 'adapters',
  trigger: 'triggers',
  command: 'commands',
  'output-type': 'output-types',
  hook: 'hooks',
  'front-door': 'front-doors',
  // The checks a process's `skip_if` names (FR-04.06, FR-01.08, ADR-0026).
  check: 'checks',
};

/**
 * Kinds whose parts apply to the whole app, so they're read from your colony and the app only, never
 * from a project's `mods/` (ADR-0010 point 1).
 */
export const GLOBAL_ONLY: ReadonlySet<Kind> = new Set();

/** The manifest's file name inside a part's folder: `<kind>.toml` (ADR-0005). */
export function manifestFile(kind: Kind): string {
  return `${kind}.toml`;
}

export function isKind(value: string): value is Kind {
  return (KINDS as readonly string[]).includes(value);
}

/** The kind whose folder is `folder` (e.g. `adapters`), if any. */
export function kindOfFolder(folder: string): Kind | undefined {
  return KINDS.find((kind) => KIND_FOLDERS[kind] === folder);
}
