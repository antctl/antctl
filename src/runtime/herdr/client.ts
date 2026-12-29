// Talking to Herdr (ADR-0019; P07 point 0.1): its JSON-RPC 2.0 API through an `hc connect` child,
// one message per line on the child's stdin and stdout. A serving process shares one child for its
// calls; each `terminal.send` gets a child of its own, since Herdr may hold it for a person's draft
// and would leave the calls behind it unanswered. A child is started with no shell and without the
// pane control variables (so antctl calls as no terminal, and `hc` finds the core on its own),
// opened on first use with `hello` at protocol generation 1. The shared one is reopened with
// back-off when it exits; calls in flight then fail as `cut-off`, never as an agent's or an
// adapter's failure. A call that gets no answer in time closes its child (no back-off), cutting off
// the others on it; those calls, and it, are made once more on a new one when that is safe: reading
// calls, label, interrupt, kill and rm, and `terminal.run` only after looking for the run's
// terminal. A send is never repeated. Errors are read by their `data.kind`. No socket path is
// guessed and no native module is needed (NFR-11).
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
  /** Cut off because the client closed the connection after another call got no answer. */
  readonly dropped: boolean;

  constructor(
    readonly kind: string,
    message: string,
    options: { fix?: string; dropped?: boolean } = {},
  ) {
    super(message, options);
    this.name = 'HerdrError';
    this.dropped = options.dropped === true;
  }
}

/** True when a call got no answer because of its connection, so making it once more may work. */
function unanswered(error: unknown): boolean {
  return error instanceof HerdrError && (error.kind === 'timeout' || error.dropped);
}

/** The calls that may simply be made again; `rm` and `terminal.run` have rules of their own. */
const REPEATABLE: ReadonlySet<string> = new Set([
  'terminal.list',
  'terminal.get',
  'terminal.read',
  'terminal.label',
  'terminal.interrupt',
  'terminal.kill',
]);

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
  /** How many times its program stopped working (P65); none from a Herdr that doesn't say. */
  turn: v.optional(v.number()),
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

/** One `hc connect` child and the calls waiting on it. */
interface Link {
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, Pending>;
  stderr: string;
  /** Why it takes no more calls: the child went, or antctl closed it. */
  dead?: 'exited' | 'dropped' | 'closed';
  /** Resolves once the child is gone. */
  gone: Promise<void>;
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
  /** The shared connection. */
  private link: Link | undefined;
  /** The shared connection once its `hello` answered. */
  private opened: Promise<{ link: Link; hello: HerdrHello }> | undefined;
  private greeted: { link: Link; hello: HerdrHello } | undefined;
  /** The connections of the sends under way, until their children are gone. */
  private readonly sends = new Set<Link>();
  private nextId = 1;
  /** Exits in a row without a `hello` answered since, for the back-off. */
  private failures = 0;
  private lastExit = 0;
  private closed = false;
  /** `hc connect` children started so far, for tests. */
  starts = 0;

  constructor(private readonly options: HerdrClientOptions) {}

  /**
   * What the core said of itself on the shared connection, while that connection is open. An
   * `hc connect` exits as soon as its core stops, and its exit clears this at once, so an open
   * connection is proof the core runs.
   */
  get connected(): HerdrHello | undefined {
    return this.link && this.link === this.greeted?.link ? this.greeted.hello : undefined;
  }

  /** The core's `hello`, opening the shared connection when none is open. */
  hello(): Promise<HerdrHello> {
    return this.repeated(async () => (await this.shared()).hello);
  }

  private shared(): Promise<{ link: Link; hello: HerdrHello }> {
    if (this.closed) return Promise.reject(new HerdrError('cut-off', 'the Herdr client is closed'));
    if (this.opened) return this.opened;
    const opening = this.open();
    this.opened = opening;
    opening.catch(() => {
      if (this.opened === opening) this.opened = undefined;
    });
    return opening;
  }

  private async open(): Promise<{ link: Link; hello: HerdrHello }> {
    const wait =
      this.failures === 0
        ? 0
        : Math.min(
            (this.options.backoffMs ?? 250) * 2 ** (this.failures - 1),
            this.options.maxBackoffMs ?? 5_000,
          ) -
          (Date.now() - this.lastExit);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (this.closed) throw new HerdrError('cut-off', 'the Herdr client is closed');
    const link = this.start();
    this.link = link;
    const hello = await this.greet(link);
    this.failures = 0;
    this.greeted = { link, hello };
    return { link, hello };
  }

  /** `hello` on a new connection; one that doesn't answer it as it should is closed. */
  private async greet(link: Link): Promise<HerdrHello> {
    let raw: unknown;
    try {
      raw = await this.send(link, 'hello', { generation: HERDR_GENERATION });
    } catch (error) {
      this.drop(link, 'its hello failed');
      if (error instanceof HerdrError && error.kind === 'unsupported_generation') {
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
      this.drop(link, "its hello wasn't readable");
      throw new HerdrError('bad-reply', `Herdr's hello isn't one ${PRODUCT_NAME} reads`);
    }
    if (hello.output.generation !== HERDR_GENERATION) {
      this.drop(link, 'its protocol generation is another');
      throw new HerdrError(
        'unsupported_generation',
        `Herdr's core speaks protocol generation ${hello.output.generation}, not ${HERDR_GENERATION}`,
        { fix: 'update Herdr, or set runtime to "native" in the settings file' },
      );
    }
    return hello.output;
  }

  private start(): Link {
    const { program } = this.options;
    const child = spawn(program.program, [...program.prefix, 'connect'], {
      env: withoutControlVariables(this.options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.starts++;
    let ended = (): void => undefined;
    const gone = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const link: Link = { child, pending: new Map(), stderr: '', gone };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      link.stderr = (link.stderr + text).slice(-4000);
    });
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(link, line));
    child.on('error', (error) => {
      // Without a pid it never started, so no exit follows.
      if (child.pid === undefined) ended();
      this.lost(link, `hc connect didn't start: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      ended();
      const why = signal ? `signal ${signal}` : `exit code ${String(code)}`;
      this.lost(link, `hc connect exited (${why})`);
    });
    child.stdin.on('error', () => undefined);
    return link;
  }

  /** Forgets `link` as the shared connection, if it is that: the next call opens a new one. */
  private forget(link: Link): boolean {
    if (this.link !== link) return false;
    this.link = undefined;
    this.opened = undefined;
    return true;
  }

  /** Takes the calls waiting on `link` off it, to be rejected. */
  private take(link: Link): Pending[] {
    const calls = [...link.pending.values()];
    link.pending.clear();
    for (const call of calls) clearTimeout(call.timer);
    return calls;
  }

  /** The child of `link` is gone by itself: every call on it is cut off. */
  private lost(link: Link, message: string): void {
    if (link.dead) return;
    link.dead = 'exited';
    if (this.forget(link)) {
      this.failures++;
      this.lastExit = Date.now();
    }
    // What `hc` printed when it failed (e.g. no core: `unavailable`), when it says.
    let printed: ReturnType<typeof errorOf>;
    try {
      printed = errorOf(JSON.parse(link.stderr.trim().split('\n').at(-1) ?? ''));
    } catch {
      printed = undefined;
    }
    for (const call of this.take(link)) {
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

  /** Ends `link`'s child on purpose, cutting off the calls still waiting on it; no back-off. */
  private drop(link: Link, why: string): void {
    if (link.dead) return;
    link.dead = 'dropped';
    this.forget(link);
    for (const call of this.take(link)) {
      call.reject(
        new HerdrError('cut-off', `${call.method}: hc connect was closed, ${why}`, {
          dropped: true,
        }),
      );
    }
    const { child } = link;
    child.stdin.end();
    if (child.pid !== undefined && child.exitCode === null) void killTree(child.pid);
  }

  /** Closes `link` and waits for its child to go, killing it if it stays. */
  private async end(link: Link): Promise<void> {
    const { child } = link;
    if (!link.dead) {
      link.dead = 'closed';
      this.forget(link);
      for (const call of this.take(link)) {
        call.reject(new HerdrError('cut-off', `${call.method}: the Herdr client closed`));
      }
      child.stdin.end();
    }
    const timer = setTimeout(() => {
      if (child.pid !== undefined) void killTree(child.pid);
    }, 2_000);
    await link.gone;
    clearTimeout(timer);
  }

  private receive(link: Link, line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const id = (message as { id?: unknown }).id;
    if (typeof id !== 'number') return;
    const call = link.pending.get(id);
    if (!call) return;
    link.pending.delete(id);
    clearTimeout(call.timer);
    const error = errorOf(message);
    if (error) {
      call.reject(new HerdrError(error.kind, `${call.method}: ${error.message}`));
      return;
    }
    call.resolve((message as { result?: unknown }).result);
  }

  private send(
    link: Link,
    method: string,
    params: Record<string, unknown>,
    callTimeoutMs?: number,
  ): Promise<unknown> {
    if (link.dead) {
      return Promise.reject(
        new HerdrError('cut-off', `${method}: hc connect isn't open`, {
          dropped: link.dead === 'dropped',
        }),
      );
    }
    const id = this.nextId++;
    const timeoutMs = callTimeoutMs ?? this.options.callTimeoutMs ?? HERDR_CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        link.pending.delete(id);
        reject(
          new HerdrError('timeout', `${method}: Herdr didn't answer within ${timeoutMs / 1000} s`),
        );
        this.drop(link, `as ${method} got no answer`);
      }, timeoutMs);
      link.pending.set(id, { method, resolve, reject, timer });
      link.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  /** `once`, and once more when it got no answer; never a third time. */
  private async repeated<T>(once: () => Promise<T>): Promise<T> {
    try {
      return await once();
    } catch (error) {
      if (this.closed || !unanswered(error)) throw error;
      return once();
    }
  }

  /** One call on the shared connection, after its `hello`; made again only when that is safe. */
  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    const once = async () => this.send((await this.shared()).link, method, params, timeoutMs);
    return REPEATABLE.has(method) ? this.repeated(once) : once();
  }

  private parsed<S extends v.GenericSchema>(
    schema: S,
    method: string,
    raw: unknown,
  ): v.InferOutput<S> {
    const result = v.safeParse(schema, raw);
    if (!result.success)
      throw new HerdrError(
        'bad-reply',
        `${method}: Herdr's answer isn't one ${PRODUCT_NAME} reads`,
      );
    return result.output;
  }

  private async checked<S extends v.GenericSchema>(
    schema: S,
    method: string,
    params: Record<string, unknown>,
  ): Promise<v.InferOutput<S>> {
    return this.parsed(schema, method, await this.call(method, params));
  }

  /**
   * Starts a program in a new terminal (P07 point 0.4); `name_taken` when its name is. When no
   * answer comes it may have started all the same, so before asking once more the terminal labelled
   * with the run is looked for, and used when it's there.
   */
  async run(terminal: RunTerminal): Promise<HerdrTerminal> {
    const once = () =>
      this.checked(TerminalSchema, 'terminal.run', {
        argv: [...terminal.argv],
        cwd: terminal.cwd,
        env: terminal.env,
        name: terminal.name,
        labels: terminal.labels,
        no_parent: terminal.noParent,
        no_notify: terminal.noNotify,
      });
    const { run } = terminal.labels;
    const started = async () => (await this.list({ run: run! }, true))[0];
    try {
      return await once();
    } catch (error) {
      // Without the run's label there's nothing to find it by, so it isn't asked again.
      if (this.closed || run === undefined || !unanswered(error)) throw error;
      const there = await started();
      if (there) return there;
      try {
        return await once();
      } catch (again) {
        if (!(again instanceof HerdrError && again.kind === 'name_taken')) throw again;
        // The first may have turned up meanwhile, under this name.
        const late = await started();
        if (late) return late;
        throw again;
      }
    }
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
   * person's unfinished draft. So it has a connection of its own too, and is never made again: the
   * text could be typed twice.
   */
  async sendWhenIdle(
    terminal: string,
    text: string,
    timeoutMs = HERDR_SEND_TIMEOUT_MS,
    // A program that finished its turn reports `done`, which Herdr's `if` can't name: then the send
    // goes without it, still never forced and still held for a person's unfinished draft.
    when: 'idle' | 'done' = 'idle',
  ): Promise<{ turn: number; started: boolean | null; status: string | null }> {
    if (this.closed) throw new HerdrError('cut-off', 'the Herdr client is closed');
    const link = this.start();
    this.sends.add(link);
    try {
      await this.greet(link);
      const params = {
        terminal,
        text,
        ...(when === 'idle' ? { if: 'idle' } : {}),
        force: false,
        wait: false,
      };
      return this.parsed(
        SendSchema,
        'terminal.send',
        await this.send(link, 'terminal.send', params, timeoutMs),
      );
    } finally {
      // Not waited for: `close` does, while it is in `sends`.
      void this.end(link).then(() => this.sends.delete(link));
    }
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
    const once = async () =>
      (await this.checked(RemoveSchema, 'terminal.rm', { terminal })).removed;
    try {
      return await once();
    } catch (error) {
      if (this.closed || !unanswered(error)) throw error;
      try {
        return await once();
      } catch (again) {
        // Gone already: the first one worked.
        if (again instanceof HerdrError && again.kind === 'not_found') return terminal;
        throw again;
      }
    }
  }

  /** The terminal's screen and `lines` of history: for tests and the probe, never for a run's state. */
  async read(terminal: string, lines = 1000): Promise<string> {
    return (await this.checked(ReadSchema, 'terminal.read', { terminal, lines })).text;
  }

  /** Closes every connection; calls fail from then on. */
  async close(): Promise<void> {
    this.closed = true;
    const links = [...this.sends, ...(this.link ? [this.link] : [])];
    await Promise.all(links.map((link) => this.end(link)));
  }
}
