// The runtimes' names (ADR-0019; P07 point 0.3): `runtime` in the settings file is `auto`,
// `native`, or the name of a terminal manager antctl knows (v1: `herdr`).

/** The terminal managers antctl knows. */
export const TERMINAL_MANAGERS = ['herdr'] as const;
export type TerminalManagerName = (typeof TERMINAL_MANAGERS)[number];

/** The runtimes a run can use. */
export const RUNTIMES = ['native', ...TERMINAL_MANAGERS] as const;
export type RuntimeName = (typeof RUNTIMES)[number];

/** What `runtime` may say. */
export const RUNTIME_SETTINGS = ['auto', ...RUNTIMES] as const;
export type RuntimeSetting = (typeof RUNTIME_SETTINGS)[number];

export function isRuntimeName(value: unknown): value is RuntimeName {
  return typeof value === 'string' && (RUNTIMES as readonly string[]).includes(value);
}
