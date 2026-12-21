// Talking to Herdr (ADR-0019; P07 point 0.1): its JSON-RPC 2.0 API through one `hc connect` child
// per serving process, one message per line on the child's stdin and stdout. The child is started
// with no shell and without the pane control variables (so antctl calls as no terminal, and `hc`
// finds the core on its own), opened on first use with `hello` at protocol generation 1, and
// reopened with back-off when it exits; calls in flight then fail as `cut-off`, never as an agent's
// or an adapter's failure. Errors are read by their `data.kind`. No socket path is guessed and no
// native module is needed (NFR-11).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as v from 'valibot';
import { AppError } from '../../errors.js';
import { killTree } from '../../proc/kill.js';
import type { ResolvedProgram } from '../../proc/resolve.js';
import { PRODUCT_NAME } from '../../name.js';

/** The protocol generation antctl speaks. */
export const HERDR_GENERATION = 1;

/** How long one call may take (P07 point 0.1). */
export const HERDR_CALL_TIMEOUT_MS = 10_000;

/**
 * How long a `terminal.send` may take (P42 point 4): Herdr holds the text back while a person has
 * an unfinished draft, for up to 60 s since their last key, so the call waits longer than that.
 */
export const HERDR_SEND_TIMEOUT_MS = 75_000;

/** The variables that let a program in a pane drive the terminal manager (ADR-0019). */
export const HC_CONTROL_VARIABLES = ['HC_TERMINAL_SOCKET', 'HC_TERMINAL_ID', 'HC_SCOPE'] as const;

/**
 * What went wrong with a call: Herdr's own `data.kind` (`name_taken`, `not_found`, `unavailable`,
 * `spawn_failed`, `live`, `finished`, `unsupported_generation`…), or the client's: `cut-off` (the
 * `hc connect` child went away), `timeout`, `bad-reply`.
 */
export class HerdrError extends AppError {
  constructor(
    readonly kind: string,
    message: string,
    options: { fix?: string } = {},
  ) {
    super(message, options);
    this.name = 'HerdrError';
  }
}

/** A terminal as Herdr describes it; the fields antctl reads. */
export const TerminalSchema = v.looseObject({
  address: v.string(),
  name: v.optional(v.nullable(v.string()), null),
  labels: v.optional(v.record(v.string(), v.string()), {}),
  argv: v.optional(v.array(v.string()), []),
  cwd: v.optional(v.string(), ''),
  state: v.string(),
  pid: v.optional(v.nullable(v.number()), null),
  exit_code: v.optional(v.nullable(v.number()), null),
  reason: v.optional(v.nullable(v.string()), null),
  created_ms: v.optional(v.number(), 0),
  status: v.optional(v.nullable(v.looseObject({ state: v.string() })), null),
  /** What runs in it now (P42 point 4); none once it has finished. */
  foreground: v.optional(v.nullable(v.looseObject({ name: v.string() })), null),
  /** What the program set as the terminal's title, e.g. a Claude session's `Antctl flows overview` (P46 point 4). */
  title: v.optional(v.nullable(v.string()), null),
});
export type HerdrTerminal = v.InferOutput<typeof TerminalSchema>;

const HelloSchema = v.looseObject({
  generation: v.number(),
  version: v.string(),
  core: v.looseObject({ id: v.string(), name: v.string() }),
  methods: v.optional(v.array(v.string()), []),
});
export type HerdrHello = v.InferOutput<typeof HelloSchema>;

const ListSchema = v.looseObject({ terminals: v.array(TerminalSchema) });
const ReadSchema = v.looseObject({ text: v.optional(v.string(), '') });
const InterruptSchema = v.looseObject({ outcome: v.string(), key: v.optional(v.string(), '') });
const RemoveSchema = v.looseObject({ removed: v.string() });
const SendSchema = v.looseObject({
  turn: v.optional(v.number(), 0),
  started: v.optional(v.nullable(v.boolean()), null),
  status: v.optional(v.nullable(v.string()), null),
});

/** `terminal.run`'s parameters as antctl uses them (P07 point 0.4). */
export interface RunTerminal {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  name: string;
  labels: Record<string, string>;
  noParent: boolean;
  noNotify: boolean;
}

export interface HerdrClientOptions {
  /** `hc` as found on the PATH (or a fake one, for tests). */
  program: ResolvedProgram;
  /** The environment the child is started from; the pane control variables are left out. */
  env: NodeJS.ProcessEnv;
  callTimeoutMs?: number;
  /** The first wait before reopening after the child exited; it doubles each time, up to `maxBackoffMs`. */
  backoffMs?: number;
  maxBackoffMs?: number;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: HerdrError) => void;
  timer: NodeJS.Timeout;
}

/** `env` without the pane control variables, whatever their case. */
export function withoutControlVariables(env: NodeJS.ProcessEnv): Record<string, string> {
  const control = new Set<string>(HC_CONTROL_VARIABLES.map((name) => name.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !control.has(name.toUpperCase())) out[name] = value;
  }
  return out;
}

/** Herdr's error object from a reply, or from the JSON `hc` prints when it fails. */
function errorOf(raw: unknown): { kind: string; message: string; hint?: string } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const error = (raw as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  const { message, data, kind, hint } = error as Record<string, unknown>;
  const fromData =
    typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  const found = fromData.kind ?? kind;
  return {
    kind: typeof found === 'string' ? found : 'error',
    message: typeof message === 'string' ? message : 'Herdr refused the call',
    ...(typeof (fromData.hint ?? hint) === 'string' ? { hint: String(fromData.hint ?? hint) } : {}),
  };
}

export class HerdrClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  /** The open connection's `hello`, once it answered. */
  private opened: Promise<HerdrHello> | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private stderr = '';
  /** Exits in a row without a `hello` answered since, for the back-off. */
  private failures = 0;
  private lastExit = 0;
  private closed = false;
  /** `hc connect` children started so far, for tests. */
  starts = 0;

  constructor(private readonly options: HerdrClientOptions) {}

  /** The open child's pid, if one runs. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The core's `hello`, opening the connection when none is open. */
  hello(): Promise<HerdrHello> {
    if (this.closed) return Promise.reject(new HerdrError('cut-off', 'the Herdr client is closed'));
    this.opened ??= this.open();
    return this.opened;
  }

  private async open(): Promise<HerdrHello> {
    const wait =
      this.failures === 0
        ? 0
        : Math.min(
            (this.options.backoffMs ?? 250) * 2 ** (this.failures - 1),
            this.options.maxBackoffMs ?? 5_000,
          ) -
          (Date.now() - this.lastExit);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.start();
    let raw: unknown;
    try {
      raw = await this.send('hello', { generation: HERDR_GENERATION });
    } catch (error) {
      this.opened = undefined;
      if (error instanceof HerdrError && error.kind === 'unsupported_generation') {
        this.stopChild();
        throw new HerdrError(
          'unsupported_generation',
          `Herdr's core doesn't speak protocol generation ${HERDR_GENERATION}: ${error.message}`,
          { fix: 'update Herdr, or set runtime to "native" in the settings file' },
        );
      }
      throw error;
    }
    const hello = v.safeParse(HelloSchema, raw);
    if (!hello.success) {
      this.opened = undefined;
      this.stopChild();
      throw new HerdrError('bad-reply', `Herdr's hello isn't one ${PRODUCT_NAME} reads`);
    }
    if (hello.output.generation !== HERDR_GENERATION) {
      this.opened = undefined;
      this.stopChild();
      throw new HerdrError(
        'unsupported_generation',
        `Herdr's core speaks protocol generation ${hello.output.generation}, not ${HERDR_GENERATION}`,
        { fix: 'update Herdr, or set runtime to "native" in the settings file' },
      );
    }
    this.failures = 0;
    return hello.output;
  }

  private start(): void {
    const { program } = this.options;
    const child = spawn(program.program, [...program.prefix, 'connect'], {
      env: withoutControlVariables(this.options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.starts++;
    this.stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-4000);
    });
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    child.on('error', (error) => this.lost(child, `hc connect didn't start: ${error.message}`));
    child.on('exit', (code, signal) => {
      const why = signal ? `signal ${signal}` : `exit code ${String(code)}`;
      this.lost(child, `hc connect exited (${why})`);
    });
    child.stdin.on('error', () => undefined);
    this.child = child;
  }

  /** The child `child` is gone: every call on it is cut off, and the next call reopens. */
  private lost(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.opened = undefined;
    this.failures++;
    this.lastExit = Date.now();
    // What `hc` printed when it failed (e.g. no core: `unavailable`), when it says.
    let printed: ReturnType<typeof errorOf>;
    try {
      printed = errorOf(JSON.parse(this.stderr.trim().split('\n').at(-1) ?? ''));
    } catch {
      printed = undefined;
    }
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      clearTimeout(call.timer);
      call.reject(
        printed && call.method === 'hello'
          ? new HerdrError(
              printed.kind,
              `${printed.message}${printed.hint ? ` (${printed.hint})` : ''}`,
            )
          : new HerdrError('cut-off', `${call.method}: ${message}`),
      );
    }
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const id = (message as { id?: unknown }).id;
    if (typeof id !== 'number') return;
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    const error = errorOf(message);
    if (error) {
      call.reject(new HerdrError(error.kind, `${call.method}: ${error.message}`));
      return;
    }
    call.resolve((message as { result?: unknown }).result);
  }

  private send(
    method: string,
    params: Record<string, unknown>,
    callTimeoutMs?: number,
  ): Promise<unknown> {
    const child = this.child;
    if (!child)
      return Promise.reject(new HerdrError('cut-off', `${method}: hc connect isn't open`));
    const id = this.nextId++;
    const timeoutMs = callTimeoutMs ?? this.options.callTimeoutMs ?? HERDR_CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new HerdrError('timeout', `${method}: Herdr didn't answer within ${timeoutMs / 1000} s`),
        );
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  /** One call, after the connection's `hello`. */
  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    await this.hello();
    return this.send(method, params, timeoutMs);
  }

  private async checked<S extends v.GenericSchema>(
    schema: S,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<v.InferOutput<S>> {
    const result = v.safeParse(schema, await this.call(method, params, timeoutMs));
    if (!result.success)
      throw new HerdrError(
        'bad-reply',
        `${method}: Herdr's answer isn't one ${PRODUCT_NAME} reads`,
      );
    return result.output;
  }

  /** Starts a program in a new terminal (P07 point 0.4); `name_taken` when its name is. */
  run(terminal: RunTerminal): Promise<HerdrTerminal> {
    return this.checked(TerminalSchema, 'terminal.run', {
      argv: [...terminal.argv],
      cwd: terminal.cwd,
      env: terminal.env,
      name: terminal.name,
      labels: terminal.labels,
      no_parent: terminal.noParent,
      no_notify: terminal.noNotify,
    });
  }

  /** The terminals carrying every one of `labels`; finished ones too with `all`. */
  async list(labels: Record<string, string> = {}, all = false): Promise<HerdrTerminal[]> {
    return (await this.checked(ListSchema, 'terminal.list', { labels, all })).terminals;
  }

  get(terminal: string): Promise<HerdrTerminal> {
    return this.checked(TerminalSchema, 'terminal.get', { terminal });
  }

  /** Sets labels; `key: ''` removes one. */
  label(terminal: string, labels: Record<string, string>): Promise<HerdrTerminal> {
    return this.checked(TerminalSchema, 'terminal.label', { terminal, labels });
  }

  /**
   * Shows the terminal beside you in Herdr: its `show=beside` label has Herdr's sidebar open it in
   * a pane on your right (DESIGN A10 "The simple view": a running task's Open in the terminal
   * manager).
   */
  show(terminal: string): Promise<HerdrTerminal> {
    return this.label(terminal, { show: 'beside' });
  }

  /**
   * Types `text` into the terminal and presses Enter, only when its status is exactly `idle`
   * (P42 point 4); never forced, so a blocked program, a busy one or a changed status refuses it
   * (`HerdrError`, whatever its kind). It has its own long wait: Herdr holds the text for a
   * person's unfinished draft.
   */
  sendWhenIdle(
    terminal: string,
    text: string,
    timeoutMs = HERDR_SEND_TIMEOUT_MS,
    // A program that finished its turn reports `done`, which Herdr's `if` can't name: then the send
    // goes without it, still never forced and still held for a person's unfinished draft.
    when: 'idle' | 'done' = 'idle',
  ): Promise<{ turn: number; started: boolean | null; status: string | null }> {
    return this.checked(
      SendSchema,
      'terminal.send',
      { terminal, text, ...(when === 'idle' ? { if: 'idle' } : {}), force: false, wait: false },
      timeoutMs,
    );
  }

  /** Presses the terminal's stop key; it never escalates. */
  interrupt(terminal: string, timeoutSeconds = 2): Promise<{ outcome: string }> {
    return this.checked(InterruptSchema, 'terminal.interrupt', {
      terminal,
      timeout: timeoutSeconds,
    });
  }

  /** Ends the terminal's program: hangup, then terminate, then kill. */
  kill(terminal: string): Promise<HerdrTerminal> {
    return this.checked(TerminalSchema, 'terminal.kill', { terminal });
  }

  /** Removes a finished terminal (`live` while it isn't). */
  async rm(terminal: string): Promise<string> {
    return (await this.checked(RemoveSchema, 'terminal.rm', { terminal })).removed;
  }

  /** The terminal's screen and `lines` of history: for tests and the probe, never for a run's state. */
  async read(terminal: string, lines = 1000): Promise<string> {
    return (await this.checked(ReadSchema, 'terminal.read', { terminal, lines })).text;
  }

  private stopChild(): void {
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    child.stdin.end();
    if (child.pid !== undefined && child.exitCode === null) void killTree(child.pid);
  }

  /** Closes the connection; calls fail from then on. */
  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    const gone = new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    this.child = undefined;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new HerdrError('cut-off', `${call.method}: the Herdr client closed`));
    }
    this.pending.clear();
    child.stdin.end();
    const timer = setTimeout(() => {
      if (child.pid !== undefined) void killTree(child.pid);
    }, 2_000);
    await gone;
    clearTimeout(timer);
  }
}
