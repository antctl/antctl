// The environment the harness gives the processes it starts (ADR-0012, ADR-0020): only the
// allow-listed variables, read from yours. Names are matched without case on Windows, where
// variable names don't have one.

/** The value of `name` in `env`; case-insensitive on Windows. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (process.platform !== 'win32') return undefined;
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : env[key];
}

/** The allow-listed variables that are set in `env`, under the names the list gives them. */
export function allowedEnvironment(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = envValue(env, name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}
