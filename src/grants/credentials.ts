// `credentials.toml` (FR-07.03, ADR-0012 §3; P05 point 0.11): an optional file naming credentials,
// the environment variable each is passed under (its name by default), and which persons or
// projects may get it. It holds names only, never a value. A name with no entry may be granted to
// any person or process; a name whose entry lists `persons` may be granted only to those agents
// (persons and processes share one namespace). Its `projects` decide which tasks a credential is
// passed to, which comes with the credentials plan.
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { readTextFile } from '../files/text.js';
import { parseToml, validateToml } from '../files/toml.js';

export const CREDENTIALS_FILE = 'credentials.toml';

/** A credential's name: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
export const CREDENTIAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const names = v.array(v.pipe(v.string(), v.minLength(1, "can't be empty")));

const EntrySchema = v.pipe(
  v.strictObject({
    env: v.optional(
      v.pipe(
        v.string(),
        v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name'),
      ),
    ),
    persons: v.optional(names),
    projects: v.optional(names),
    // How a stored value's bytes are text (ADR-0012 §1, P08 point 0.6).
    encoding: v.optional(v.picklist(['utf16le', 'utf8'], 'must be utf16le or utf8')),
    // A copied local file (ADR-0012 §5): `kind = "file"` with the path of the file in `source`.
    kind: v.optional(v.picklist(['value', 'file'], 'must be value or file')),
    source: v.optional(v.pipe(v.string(), v.minLength(1, "can't be empty"))),
  }),
  v.check(
    (entry) => entry.kind !== 'file' || entry.source !== undefined,
    'a file credential needs its source: the path of the file to copy',
  ),
);

const CredentialsSchema = v.record(
  v.pipe(v.string(), v.regex(CREDENTIAL_NAME, "must be a credential's name")),
  EntrySchema,
);

export type CredentialEntry = v.InferOutput<typeof EntrySchema>;

/** Why `name` can't be a credential's name, or undefined. */
export function badCredentialName(name: string): string | undefined {
  return CREDENTIAL_NAME.test(name)
    ? undefined
    : "a credential's name is letters, digits, '.', '_' and '-', at most 64 characters";
}

/** The entries of your `credentials.toml`; none when there's no such file. */
export async function readCredentials(home: string): Promise<Map<string, CredentialEntry>> {
  const file = path.join(home, CREDENTIALS_FILE);
  if (!existsSync(file)) return new Map();
  const text = await readTextFile(file);
  const data = validateToml(CredentialsSchema, parseToml(text, file), text, file);
  return new Map(Object.entries(data));
}

/** The environment variable a credential is passed under: its entry's `env`, or its name. */
export function credentialEnv(name: string, entry: CredentialEntry | undefined): string {
  return entry?.env ?? name;
}

/** Why `agent` (its name) may not be granted `name` under its entry's scope, or undefined. */
export function scopeProblem(
  name: string,
  entry: CredentialEntry | undefined,
  agent: string,
): string | undefined {
  if (!entry?.persons || entry.persons.includes(agent)) return undefined;
  return `${CREDENTIALS_FILE} gives ${name} only to ${entry.persons.join(', ') || 'nobody'}`;
}
