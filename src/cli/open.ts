import { appVersion } from '../app.js';
import { ledgerFile } from '../home/home.js';
import { openLedger, type Ledger, type RecordedFile } from '../ledger/ledger.js';
import { RefusedError } from '../errors.js';
import { EXAMPLES_DIR } from '../example/index.js';
import { LedgerGuard } from '../mods/guard.js';
import { BUILT_IN_DIR, PartsLoader } from '../mods/loader.js';
import type { AppFacts } from '../mods/update.js';
import { COMMAND } from '../name.js';
import { envValue } from '../proc/env.js';
import { HIDDEN_MARK, type HiddenValue } from '../redact/patterns.js';
import { daemonAlive } from '../daemon/alive.js';
import type { Context } from './context.js';
import { InjectedLedgerError } from './read-ledger.js';

export interface OpenOptions {
  /** Take today's snapshot when it's missing (FR-12.24). Off only for a restore. */
  snapshot?: boolean;
  /** Record changes to your colony first: for every command that reads it (ADR-0029). */
  record?: boolean;
  /**
   * Poke the daemon after `fn`'s write, so it acts at once (P06 point 0.21): for every command
   * that writes something the daemon acts on. With no daemon nothing is sent.
   */
  poke?: boolean;
  /** Writes no `call.attributed` row: for a look before the command itself opens the ledger (the banner). */
  quietAttribution?: boolean;
  /**
   * Hide the known credential values in what `fn` writes (ADR-0012 §6): read from the store by a
   * command of yours while no daemon serves this folder. On by default for every command that
   * records your colony or pokes the daemon, the commands that write.
   */
  secrets?: boolean;
}

/** Reads every stored value from the store, as the helper does, and hides it from here on. */
async function loadStoredValues(ctx: Context, ledger: Ledger, strict?: boolean): Promise<void> {
  const own = ledger.hiddenValues();
  const { openCredentialStore } = await import('../credentials/store.js');
  const { CredentialValues } = await import('../credentials/values.js');
  const values = new CredentialValues(
    () => ctx.io.credentialStore?.() ?? openCredentialStore(ctx.io.env),
    ledger,
    ctx.home.dir,
    ctx.io.env,
  );
  await values.load(strict ?? false);
  ledger.hideValues([...own, ...values.hidden()]);
}

/**
 * The stored values to hide in text that is about to leave the machine (P78 R8), read by this
 * command itself, helper or not. When the store can't be read, the command is refused.
 */
export async function storedValuesToSend(
  ctx: Context,
  ledger: Ledger,
): Promise<readonly HiddenValue[]> {
  try {
    await loadStoredValues(ctx, ledger, true);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new RefusedError(
      `your stored passwords couldn't be read, so they couldn't be hidden and nothing was sent: ${why}`,
      { fix: `unlock the password store (\`${COMMAND} doctor\` checks it), then run this again` },
    );
  }
  return ledger.hiddenValues();
}

/** The line that says how many stored passwords were hidden in `text`, or none. */
export function hiddenNote(text: string): string | undefined {
  const count = text.split(HIDDEN_MARK).length - 1;
  if (count === 0) return undefined;
  return `note: hid ${count} stored password(s); each shows as ${HIDDEN_MARK}<name>]`;
}

/**
 * The credential values a command hides in what it writes (ADR-0012 §6, FR-07.10). A run's call
 * hides the values of the known credentials its own environment holds, with no store call; a
 * command of yours that writes reads every known value from the store itself while no daemon
 * serves the folder (the daemon reads them for its own writes). A store that fails is a note.
 * The credentials code loads here, not at the top, so `guardedLoader`'s importers don't load it
 * (P20 phase 2).
 */
async function hideKnownValues(ctx: Context, ledger: Ledger, options: OpenOptions): Promise<void> {
  const caller = ledger.verifiedCaller;
  try {
    if (caller.kind === 'run') {
      const { knownCredentials } = await import('../credentials/values.js');
      const hidden = [];
      for (const request of await knownCredentials(ledger, ctx.home.dir)) {
        const value = envValue(ctx.io.env, request.env);
        if (value) hidden.push({ name: request.name, value });
      }
      if (hidden.length > 0) ledger.hideValues(hidden);
      return;
    }
    if (caller.kind !== 'local' || !(options.secrets ?? (options.record || options.poke))) return;
    if ((await daemonAlive(ctx.home.dir, ledger)).alive) return;
    await loadStoredValues(ctx, ledger);
  } catch (error) {
    ctx.io.stderr(
      `note: the credential values couldn't be read, so only the secret patterns are hidden: ${error instanceof Error ? error.message : String(error)}
`,
    );
  }
}

/** One line per recorded file whose stored version had a secret hidden (FR-12.13). */
export function redactionNotices(recorded: RecordedFile[]): string[] {
  return recorded
    .filter((file) => file.redactions.length > 0)
    .map((file) => {
      const names = file.redactions.map((r) =>
        r.count > 1 ? `${r.pattern} ×${r.count}` : r.pattern,
      );
      return `note: hid a secret in ${file.path} before storing its history (${names.join(', ')}); the file itself still has it`;
    });
}

/** The app this command runs as: its version, built-in parts and examples (tests give others). */
export function appFacts(ctx: Context): AppFacts {
  return {
    version: ctx.io.appVersion ?? appVersion(),
    builtInDir: ctx.io.builtInDir ?? BUILT_IN_DIR,
    examplesDir: ctx.io.examplesDir ?? EXAMPLES_DIR,
  };
}

/**
 * After an update (FR-04.10, FR-16.06; P11 point 0.18): the first command that opens the ledger on
 * a new version writes the `app.version` row, and says on stderr when it put a notice in your
 * inbox. A failure here is a note: it never stops the command.
 */
async function noteUpdate(ctx: Context, ledger: Ledger): Promise<void> {
  const app = appFacts(ctx);
  try {
    const { noteAppVersion } = await import('../mods/update.js');
    const update = await noteAppVersion(ledger, ctx.home.dir, app);
    if (update) {
      const { closeNest } = await import('../home/private.js');
      const closed = closeNest(ctx.io, ctx.home.dir);
      if (closed !== undefined) ctx.io.stderr(`${closed}\n`);
    }
    if (update && (update.overrides.length > 0 || update.copies.length > 0)) {
      ctx.io.stderr(
        `note: ${COMMAND} was updated to ${app.version}: ${update.overrides.length} override(s) and ${update.copies.length} copied example(s) are affected; see \`${COMMAND} inbox\`\n`,
      );
    }
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    ctx.io.stderr(`note: couldn't compare this app version with the last one: ${why}\n`);
  }
}

/** Wakes the helper, so it acts on what was just written; with no helper nothing is sent. */
export async function pokeDaemon(ledger: Ledger): Promise<void> {
  const daemon = await ledger.daemon();
  if (daemon?.pipe) await (await import('../pipe/client.js')).pokePipe(daemon.pipe);
}

/**
 * Opens your colony's ledger as the caller, takes today's snapshot if it's missing, records your
 * folder's changes if asked, runs `fn`, and closes the ledger again. The daemon takes the snapshot
 * and recording over later.
 */
export async function withLedger<T>(
  ctx: Context,
  fn: (ledger: Ledger) => Promise<T>,
  options: OpenOptions = {},
): Promise<T> {
  // The daemon's own open ledger (P25): a read only, so nothing here writes, and nothing closes it.
  if (ctx.ledger) return injected(ctx.ledger, fn, options);
  const settings = await ctx.settings();
  const ledger = await openLedger(ledgerFile(ctx.home.dir), {
    caller: ctx.caller(),
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
    processChain: ctx.io.processChain,
    ...(options.quietAttribution ? { quietAttribution: true } : {}),
  });
  const attribution = ledger.attribution;
  if (ctx.debug && attribution?.walked) {
    const whose = attribution.run ? `run ${attribution.run}'s` : "no run's";
    ctx.io.stderr(
      `debug: read the process tree in ${attribution.ms} ms: ${whose} agent process is among the parents\n`,
    );
  }
  try {
    await hideKnownValues(ctx, ledger, options);
    if (options.snapshot ?? true) {
      await ledger.snapshot({ replace: false, keep: settings.ledger.snapshots });
      await noteUpdate(ctx, ledger);
    }
    if (options.record) {
      const { recordFolder } = await import('../history/recorder.js');
      const { recorded } = await recordFolder(ledger, ctx.home.dir);
      for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
    }
    const result = await fn(ledger);
    if (options.poke) await pokeDaemon(ledger);
    return result;
  } finally {
    await ledger.close();
  }
}

/** `withLedger` with the daemon's ledger: refuses what a read never does (see `InjectedLedgerError`). */
function injected<T>(
  ledger: Ledger,
  fn: (ledger: Ledger) => Promise<T>,
  options: OpenOptions,
): Promise<T> {
  if (options.snapshot !== false) throw new InjectedLedgerError('take a snapshot');
  if (options.record) throw new InjectedLedgerError("record your folder's changes");
  if (options.poke) throw new InjectedLedgerError('poke the background helper');
  return fn(ledger);
}

/**
 * The parts loader a command with the ledger open uses: your colony's and your projects' parts are
 * checked against file history first (FR-04.21, ADR-0010 point 4).
 */
export function guardedLoader(ctx: Context, ledger: Ledger): PartsLoader {
  return new PartsLoader({
    home: ctx.home.dir,
    safe: ctx.safe,
    guard: new LedgerGuard(ledger, ctx.home.dir),
    ...(ctx.io.builtInDir ? { builtInDir: ctx.io.builtInDir } : {}),
    ...(ctx.io.appVersion ? { appVersion: ctx.io.appVersion } : {}),
  });
}
