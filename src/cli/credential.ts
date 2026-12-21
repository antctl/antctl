// `antctl credential set <name> [--env <VAR>] [--encoding utf8|utf16le]` (FR-07.04, ADR-0012 §2,
// P08 point 0.6): stores a credential's value, read from a hidden prompt in your own terminal (never
// from an argument or a pipe), in this machine's credentials store. `--env` and `--encoding` are
// written into `credentials.toml` by their lines, and a `credential.set` row records the name, the
// store and the variable, never the value, so the ledger knows every name.
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  ENCODINGS,
  openCredentialStore,
  type CredentialStore,
  type Encoding,
} from '../credentials/store.js';
import { RefusedError, UsageError } from '../errors.js';
import { setTomlValue } from '../files/toml-edit.js';
import { readTextFile } from '../files/text.js';
import { writeTextFile } from '../files/write.js';
import {
  CREDENTIALS_FILE,
  badCredentialName,
  credentialEnv,
  readCredentials,
} from '../grants/credentials.js';
import { writeRecorded } from '../history/recorder.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { MIN_HIDDEN_LENGTH } from '../redact/patterns.js';
import { actorOf } from './caller.js';
import type { CommandSpec } from './context.js';
import { redactionNotices, withLedger } from './open.js';

/** A new `credentials.toml`'s first lines. */
const HEADER = [
  '# Credential names, the variable each is passed under, and who may get them (FR-07.03).',
  `# Values are never here: \`${COMMAND} credential set <name>\` keeps them in your OS credential store.`,
  '',
].join('\n');

/** `credentials.toml` with `name`'s `env` and `encoding` set, by their lines; or none to write. */
async function credentialsText(
  home: string,
  name: string,
  edits: { env?: string | undefined; encoding?: Encoding | undefined },
): Promise<string | undefined> {
  if (edits.env === undefined && edits.encoding === undefined) return undefined;
  const file = path.join(home, CREDENTIALS_FILE);
  let text = existsSync(file) ? await readTextFile(file) : HEADER;
  if (edits.env !== undefined) text = setTomlValue(text, [name, 'env'], edits.env, file);
  if (edits.encoding !== undefined) {
    text = setTomlValue(text, [name, 'encoding'], edits.encoding, file);
  }
  return text;
}

const setCommand: CommandSpec = {
  name: 'set',
  yours: true,
  terminal: { kind: 'prompt' },
  summary: "store a credential's value, typed at a hidden prompt",
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', "the credential's name, e.g. deploy-token")
      .option('--env <VAR>', 'the environment variable runs get it under (its name by default)')
      .option('--encoding <utf8|utf16le>', 'how its bytes are text, when a tool expects one');
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const bad = badCredentialName(name);
    if (bad) throw new UsageError(`bad credential name "${name}": ${bad}`);
    const env = options.env as string | undefined;
    if (env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) {
      throw new UsageError(`--env ${env} isn't an environment variable name`);
    }
    const asked = options.encoding as string | undefined;
    if (asked !== undefined && !(ENCODINGS as readonly string[]).includes(asked)) {
      throw new UsageError(`--encoding is ${ENCODINGS.join(' or ')}, not ${asked}`);
    }
    // The value comes only from a hidden prompt in your own terminal (FR-07.04).
    if (ctx.io.isTerminal !== true || !ctx.io.readSecret) {
      throw new UsageError(
        "a credential's value is typed at a hidden prompt, so this needs your terminal",
        {
          fix: `run \`${COMMAND} credential set ${name}\` in your own terminal; a value is never taken from an argument or a pipe`,
        },
      );
    }
    const readSecret = ctx.io.readSecret;
    const done = await withLedger(ctx, async (ledger) => {
      const caller = ledger.verifiedCaller;
      if (caller.kind !== 'local' && caller.kind !== 'owner') {
        throw new RefusedError(`only you store a credential's value, not ${actorOf(caller)}`, {
          fix: `ask your owner to run \`${COMMAND} credential set ${name}\``,
        });
      }
      const store: CredentialStore = await (ctx.io.credentialStore?.() ??
        openCredentialStore(ctx.io.env));
      const entry = (await readCredentials(ctx.home.dir)).get(name);
      const encoding: Encoding =
        (asked as Encoding | undefined) ??
        entry?.encoding ??
        (store.kind === 'windows' ? 'utf16le' : 'utf8');
      const value = await readSecret(`value of ${name} (it isn't shown): `);
      if (value === undefined) throw new UsageError('cancelled: nothing was stored');
      if (value === '') throw new UsageError('nothing was typed: nothing was stored');
      await store.write(name, value, encoding);
      const text = await credentialsText(ctx.home.dir, name, {
        env,
        encoding: asked as Encoding | undefined,
      });
      const recorded =
        text === undefined
          ? []
          : await writeRecorded(ledger, ctx.home.dir, async () => {
              await writeTextFile(path.join(ctx.home.dir, CREDENTIALS_FILE), text);
              return [CREDENTIALS_FILE];
            });
      const variable = env ?? credentialEnv(name, entry);
      const row = await ledger.recordCredentialSet({
        name,
        store: store.kind,
        env: variable,
        encoding,
      });
      return { store, variable, row, recorded, short: value.length < MIN_HIDDEN_LENGTH };
    });
    ctx.io.stdout(
      `stored ${name} in ${done.store.label} (row #${done.row.seq}); a run that holds it gets it as ${done.variable}\n`,
    );
    if (done.short) {
      ctx.io.stderr(
        `note: a value shorter than ${MIN_HIDDEN_LENGTH} characters isn't hidden as itself in what ${PRODUCT_NAME} stores, only by the secret patterns\n`,
      );
    }
    for (const line of redactionNotices(done.recorded)) ctx.io.stderr(`${line}\n`);
  },
};

// `antctl credential set <name>` (P08 phase 3; FR-07.04, ADR-0012 §2).
export const credentialCommand: CommandSpec = {
  name: 'credential',
  summary: "store a credential's value in your OS credential store",
  needsHome: true,
  subcommands: [setCommand],
  run() {
    throw new UsageError('say what to do with the credential', {
      fix: `use \`${COMMAND} credential set <name>\``,
    });
  },
};
