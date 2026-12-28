// The harness's side of the modification host (ADR-0010): starts the host as a child process
// (`node <host entry>`, no shell), sends calls, and turns every way a call can go wrong into an
// error the caller can show: a part that throws, hangs or exits the host. A timeout or an exit
// stops the host; the next call starts a new one, and the calls it cut off are tried again there,
// so only the part whose own call failed is blamed (ADR-0010). With the daemon off, each command
// starts its own host on first use and stops it when it ends.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import * as v from 'valibot';
import {
  ADAPTER_DEFAULTS,
  REQUIRED_FUNCTIONS,
  type AdapterFunction,
} from '../adapters/contract.js';
import { APP_DIR } from '../app.js';
import { AppError } from '../errors.js';
import type { LoadedPart } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { DEFAULT_SETTINGS } from '../settings/settings.js';
import { killTree } from '../proc/kill.js';
import {
  HOST_INTERFACE,
  type CallMessage,
  type ErrorCode,
  type HostMessage,
  type LogLevel,
} from './protocol.js';

/** The host's entry script in the built app. */
export const HOST_ENTRY = path.join(APP_DIR, 'dist', 'host', 'host.js');

/** A call that failed: in the part, in the host, or in the harness's checks of its result. */
export class HostCallError extends AppError {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly part: string,
    /** Its module failed to load in the host (ADR-0010 point 8). */
    readonly loading: boolean = false,
    /** A `not-found` for a function its module doesn't have. */
    readonly missing: boolean = false,
  ) {
    super(message);
    this.name = 'HostCallError';
  }
}

export interface HostOptions {
  /** The host's environment; it gets nothing else (ADR-0012). */
  env: NodeJS.ProcessEnv;
  /** A call's timeout unless the part asks for longer (`antctl.toml`). */
  callTimeoutMs?: number;
  /** Where log lines from parts and the host go. */
  onLog?: (level: LogLevel, text: string, part?: string) => void;
  /** For tests: the Node program and host script. */
  node?: string;
  entry?: string;
}

interface Pending {
  id: string;
  /** The host it went to: the running one, or one draining after a reload. */
  child: ChildProcessWithoutNullStreams;
  part: LoadedPart;
  key: string;
  fn: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: HostCallError) => void;
  timer: NodeJS.Timeout;
  /** The answers the host had sent when the call went out. */
  answered: number;
  /** The second try of a call that was cut off. */
  retry: boolean;
  /** Its value is checked by the caller, who tells the observer (`callChecked`). */
  checked: boolean;
  /** It lists the module's functions (`functions`). */
  list: boolean;
}

/** The `<kind>/<name>` a part is called by. */
export function partKey(part: LoadedPart): string {
  return `${part.kind}/${part.manifest.name}`;
}

/**
 * What became of one call to a part, for the part's counters and strikes (ADR-0010 point 8): `ok`,
 * or the error's code; `loading` when its module failed to load in the host.
 */
export type PartOutcome =
  { ok: true } | { ok: false; code: ErrorCode; message: string; loading?: boolean };

export class ModHost {
  private child: ChildProcessWithoutNullStreams | undefined;
  /** Hosts of an earlier generation finishing their calls in flight (ADR-0010 point 3). */
  private readonly draining = new Set<ChildProcessWithoutNullStreams>();
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;
  private stderr = '';
  /** Results and errors the hosts sent so far, so a timeout can tell a hung part from a hung host. */
  private answered = 0;
  /** The second tries of calls that were cut off, one at a time (ADR-0010). */
  private retries: Promise<void> = Promise.resolve();
  /** Second tries queued or in flight: new calls wait for them, so each runs alone (ADR-0010). */
  private retrying = 0;
  /** True while `stop` ends the host: its calls are cut off and not tried again. */
  private stopping = false;
  /** Hosts started so far, for tests and logs. */
  starts = 0;
  /** Told what became of each call, for the parts' counters and strikes (ADR-0010 point 8). */
  observer: ((part: LoadedPart, outcome: PartOutcome) => void) | undefined;

  constructor(private readonly options: HostOptions) {}

  /** The running host's pid, if one runs. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Starts the host before its first call, for a caller that is short of time. */
  warm(): void {
    if (this.child === undefined) this.start();
  }

  /** Tells the observer what became of a call to `part`; an observer that throws is ignored. */
  report(part: LoadedPart, outcome: PartOutcome): void {
    try {
      this.observer?.(part, outcome);
    } catch {
      // The counters are bookkeeping; a call's result never depends on them.
    }
  }

  /**
   * Starts a fresh host for new calls, as after a modification changed (ADR-0010 point 3, FR-04.13):
   * the running one finishes the calls it has in flight (each within its timeout), then stops. The
   * modules the fresh host loads are read again from disk.
   */
  renew(): void {
    const old = this.child;
    if (!old) return;
    this.child = undefined;
    this.draining.add(old);
    this.drained(old);
  }

  /** Ends a draining host once none of its calls is in flight. */
  private drained(child: ChildProcessWithoutNullStreams): void {
    if (!this.draining.has(child)) return;
    if ([...this.pending.values()].some((call) => call.child === child)) return;
    this.draining.delete(child);
    child.stdin.end();
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.options.node ?? process.execPath, [this.options.entry ?? HOST_ENTRY], {
      env: this.options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.starts++;
    this.stderr = '';
    this.stopping = false;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-4000);
    });
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(child, line));
    child.on('error', (error) =>
      this.lost(child, `the modification host didn't start: ${error.message}`),
    );
    child.on('exit', (code, signal) => {
      const why = signal ? `signal ${signal}` : `exit code ${code}`;
      const detail = this.stderr.trim().split('\n').at(-1);
      this.lost(child, `the modification host exited (${why})${detail ? `: ${detail}` : ''}`);
    });
    // A host that can't take input has exited; the exit handler reports it.
    child.stdin.on('error', () => undefined);
    this.child = child;
    return child;
  }

  /**
   * The host `child` is gone, so every call waiting on it is cut off (ADR-0010) and tried once
   * more on a fresh host, one at a time: a call doesn't fail for what another part did (FR-08.18).
   * A second try that ran alone when the host went again took it down itself: that one counts as
   * its own part's failure.
   */
  private lost(child: ChildProcessWithoutNullStreams, message: string): void {
    const current = this.child === child;
    if (!current && !this.draining.has(child)) return;
    if (current) this.child = undefined;
    this.draining.delete(child);
    const calls = [...this.pending.values()].filter((call) => call.child === child);
    for (const call of calls) this.pending.delete(call.id);
    for (const call of calls) {
      clearTimeout(call.timer);
      const text = `${call.key}: ${message}`;
      if (call.retry && calls.length === 1) {
        this.fail(call, new HostCallError('threw', text, call.key));
      } else if (call.retry || this.stopping) {
        this.fail(call, new HostCallError('cut-off', text, call.key));
      } else {
        this.retrying++;
        this.retries = this.retries.then(() =>
          this.send(call.part, call.fn, call.args, true, call.checked, call.list)
            .then(call.resolve, call.reject)
            .finally(() => this.retrying--),
        );
      }
    }
  }

  /** Rejects `call` with `error`, telling the observer. */
  private fail(call: Pending, error: HostCallError): void {
    this.report(call.part, {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.loading ? { loading: true } : {}),
    });
    call.reject(error);
  }

  private receive(child: ChildProcessWithoutNullStreams, line: string): void {
    let message: HostMessage;
    try {
      message = JSON.parse(line) as HostMessage;
    } catch {
      this.options.onLog?.('warn', line);
      return;
    }
    if (message.v !== HOST_INTERFACE) return;
    if (message.type === 'log') {
      this.options.onLog?.(message.level, message.text, message.part);
      return;
    }
    this.answered++;
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.type === 'result') {
      // A value the caller checks is told once it's checked (`callChecked`). A listing ran none of
      // the part's functions, so it clears no strikes.
      if (!call.checked && !call.list) this.report(call.part, { ok: true });
      call.resolve(message.value);
    } else {
      const { code, loading, missing } = message;
      this.fail(call, new HostCallError(code, message.message, call.key, loading, missing));
    }
    this.drained(child);
  }

  /**
   * Calls `fn` of `part` with plain-data `args` and returns its plain-data value. The caller
   * checks the value against the kind's schema before using it; with `checked`, it tells the
   * observer how that went itself (`callChecked`).
   */
  async call(
    part: LoadedPart,
    fn: string,
    args: unknown[] = [],
    options: { checked?: boolean; list?: boolean } = {},
  ): Promise<unknown> {
    if (this.retrying > 0) {
      // While the calls a lost host cut off are tried again, a new call waits: each second try
      // runs alone on its fresh host, so the part that takes it down again is the one blamed and
      // no other part's call is cut off with it (ADR-0010 point 8, FR-08.18).
      while (this.retrying > 0) await this.retries;
      // Stopped meanwhile: it's cut off with the others, and no host starts for it.
      if (this.stopping && this.child === undefined) {
        const key = partKey(part);
        const error = new HostCallError(
          'cut-off',
          `${key}: the modification host was stopped`,
          key,
        );
        this.report(part, { ok: false, code: error.code, message: error.message });
        throw error;
      }
    }
    return this.send(part, fn, args, false, options.checked === true, options.list === true);
  }

  /** The names of the functions `part`'s module exports; it runs none of them. */
  async functions(part: LoadedPart): Promise<string[]> {
    return (await this.call(part, 'functions', [], { list: true })) as string[];
  }

  private send(
    part: LoadedPart,
    fn: string,
    args: unknown[],
    retry: boolean,
    checked: boolean,
    list: boolean,
  ): Promise<unknown> {
    const key = partKey(part);
    const entry = part.manifest.entry;
    if (entry === undefined) {
      return Promise.reject(new HostCallError('not-found', `${key} has no code`, key));
    }
    const timeoutMs = Math.max(
      this.options.callTimeoutMs ?? DEFAULT_SETTINGS.modifications.callTimeoutMs,
      part.manifest.callTimeoutMs ?? 0,
    );
    const child = this.child ?? this.start();
    const id = String(this.nextId++);
    const message: CallMessage = {
      v: HOST_INTERFACE,
      type: 'call',
      id,
      part: key,
      entry,
      fn,
      args,
      ...(list ? { list } : {}),
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const call = this.pending.get(id);
        if (!call) return;
        const took = `${key} ${fn} took longer than ${timeoutMs / 1000} s`;
        // The part's own timeout when the host kept answering other calls meanwhile, or when it
        // ran alone on a fresh host; else the host stopped answering, and the call is cut off.
        const alone = [...this.pending.values()].filter((one) => one.child === child).length === 1;
        if (this.answered > call.answered || (call.retry && alone)) {
          this.pending.delete(id);
          this.fail(
            call,
            new HostCallError('timeout', `${took}; the modification host was restarted`, key),
          );
          // A part that hangs may hang the host: stop it, and the next call starts a fresh one.
          this.restart(child, 'the modification host was stopped after another call timed out');
        } else {
          this.restart(child, `the modification host stopped answering: ${took}`);
        }
      }, timeoutMs);
      this.pending.set(id, {
        id,
        child,
        part,
        key,
        fn,
        args,
        resolve,
        reject,
        timer,
        answered: this.answered,
        retry,
        checked,
        list,
      });
      child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  private restart(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child && !this.draining.has(child)) return;
    this.lost(child, message);
    child.stdin.end();
    if (child.pid !== undefined) void killTree(child.pid);
  }

  /** Stops the host, and any still draining; calls still waiting are cut off. */
  async stop(): Promise<void> {
    const children = [...this.draining, ...(this.child ? [this.child] : [])].filter(
      (child) => child.exitCode === null && child.signalCode === null,
    );
    this.stopping = true;
    await Promise.all(
      children.map(async (child) => {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        this.lost(child, 'the modification host was stopped');
        child.stdin.end();
        const timer = setTimeout(() => {
          if (child.pid !== undefined) void killTree(child.pid);
        }, 2000);
        await exited;
        clearTimeout(timer);
      }),
    );
  }
}

/** Why `value` doesn't fit `schema`, at its first problem's key path. */
export function schemaProblem(schema: v.GenericSchema, value: unknown): string | undefined {
  const result = v.safeParse(schema, value);
  if (result.success) return undefined;
  const [first, ...rest] = result.issues;
  const at = (first.path ?? []).map((item) => String(item.key)).join('.');
  const more = rest.length > 0 ? ` (and ${rest.length} more)` : '';
  return `${at ? `${at}: ` : ''}${first.message}${more}`;
}

/**
 * What an adapter without `fn` answers: the contract's default. Throws when there is none: `error`
 * itself, or for a function every adapter needs, one that says so.
 */
function withoutFunction(
  part: LoadedPart,
  fn: string,
  args: unknown[],
  error: HostCallError,
): unknown {
  if (REQUIRED_FUNCTIONS.includes(fn as AdapterFunction)) {
    const check = `${COMMAND} check --tool ${part.manifest.name}`;
    const message = `${error.part} has no function ${fn}, which every adapter needs; \`${check}\` shows all that's missing`;
    throw new HostCallError('not-found', message, error.part, false, true);
  }
  if (!Object.hasOwn(ADAPTER_DEFAULTS, fn)) throw error;
  const fallback = ADAPTER_DEFAULTS[fn as keyof typeof ADAPTER_DEFAULTS] as (
    ...args: unknown[]
  ) => unknown;
  return fallback(...args);
}

/** A call whose value is checked against `schema` before the harness uses it (ADR-0010). */
export async function callChecked<S extends v.GenericSchema>(
  host: ModHost,
  part: LoadedPart,
  fn: string,
  args: unknown[],
  schema: S,
): Promise<v.InferOutput<S>> {
  // A stand-in host (a test's) may not count calls.
  const tell = (outcome: PartOutcome): void => {
    if (typeof host.report === 'function') host.report(part, outcome);
  };
  let value: unknown;
  try {
    value = await host.call(part, fn, args, { checked: true });
  } catch (error) {
    if (!(error instanceof HostCallError && error.missing && part.kind === 'adapter')) throw error;
    return v.parse(schema, withoutFunction(part, fn, args, error));
  }
  const result = v.safeParse(schema, value);
  if (result.success) {
    tell({ ok: true });
    return result.output;
  }
  const key = partKey(part);
  const message = `${key} ${fn} returned data that doesn't fit: ${schemaProblem(schema, value) ?? ''}`;
  tell({ ok: false, code: 'bad-result', message });
  throw new HostCallError('bad-result', message, key);
}
