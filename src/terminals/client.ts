// A console's side of the daemon's terminals (ADR-0032 point 2; P12 phase 1): list them, or attach
// to one and get its screen, then its output as it comes; send what's typed and the console's size;
// detach. The daemon's pipe is found as a poke finds it: the `daemon.started` row of the daemon that
// holds the lease (`Ledger.daemon()`).
import { EventEmitter } from 'node:events';
import net from 'node:net';
import * as v from 'valibot';
import { AppError } from '../errors.js';
import { RUN_TOKEN_ENV } from '../name.js';
import {
  HostSaysSchema,
  LineReader,
  MAX_MESSAGE_BYTES,
  PIPE_INTERFACE,
  type ConsoleCall,
  type ConsoleSays,
  type HostSays,
  type TerminalListing,
} from '../pipe/protocol.js';
import type { TerminalExit, TerminalSize } from './host.js';

/** Who a console is, as the daemon tells callers apart (ADR-0023): its run token if any, its pid. */
export interface ConsoleCaller {
  token?: string;
  pid: number;
}

/** This process as a caller, from its environment. */
export function consoleCaller(env: NodeJS.ProcessEnv = process.env): ConsoleCaller {
  const token = env[RUN_TOKEN_ENV];
  return token ? { token, pid: process.pid } : { pid: process.pid };
}

/** The daemon's terminals, or why its terminal host is off. */
export interface TerminalList {
  on: boolean;
  why?: string;
  terminals: TerminalListing[];
}

/** How an attachment ended: the program's exit, or why the daemon let go, or a detach. */
export interface AttachmentEnd {
  exit?: TerminalExit;
  why: string;
}

/** Opens a connection to the pipe, sends `first`, and hands each message that comes to `each`. */
function connect(
  address: string,
  first: ConsoleCall,
  each: (message: HostSays) => void,
  ended: (why: string) => void,
): net.Socket {
  const socket = net.createConnection(address, () => {
    socket.write(`${JSON.stringify(first)}\n`);
  });
  socket.setEncoding('utf8');
  const reader = new LineReader((line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const message = v.safeParse(HostSaysSchema, parsed);
    if (message.success) each(message.output);
  }, MAX_MESSAGE_BYTES * 64);
  socket.on('data', (chunk: string) => {
    if (!reader.push(chunk)) socket.destroy();
  });
  socket.on('error', (error: NodeJS.ErrnoException) =>
    ended(`nothing answers on the daemon's pipe (${error.code ?? error.message})`),
  );
  socket.on('close', () => ended('the daemon closed the connection'));
  return socket;
}

/** The daemon's terminals, each with what this caller may do with it. */
export function listTerminals(
  address: string,
  caller: ConsoleCaller,
  timeoutMs = 15_000,
): Promise<TerminalList> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error: AppError | undefined, list?: TerminalList): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(list!);
    };
    const timer = setTimeout(
      () => done(new AppError(`the daemon didn't answer within ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    const socket = connect(
      address,
      { v: PIPE_INTERFACE, type: 'terminals', ...caller },
      (message) => {
        if (message.type === 'terminals') {
          done(undefined, {
            on: message.on,
            ...(message.why === undefined ? {} : { why: message.why }),
            terminals: message.terminals,
          });
        } else if (message.type === 'refused') done(new AppError(message.why));
      },
      (why) => done(new AppError(why)),
    );
  });
}

/** A console attached to one of the daemon's terminals. */
export class TerminalAttachment extends EventEmitter<{
  output: [data: string];
  resized: [size: TerminalSize];
  denied: [why: string];
  end: [end: AttachmentEnd];
}> {
  /** Resolves once it has ended: the program exited, the daemon let go, or it detached. */
  readonly ended: Promise<AttachmentEnd>;
  private finished: AttachmentEnd | undefined;
  private resolveEnd!: (end: AttachmentEnd) => void;

  constructor(
    private readonly socket: net.Socket,
    /** The terminal as it was when attached, with what this console may do. */
    readonly terminal: TerminalListing,
    /** Its screen and scrollback when attached, serialized, and the size it was drawn at. */
    readonly screen: { data: string } & TerminalSize,
  ) {
    super();
    this.ended = new Promise((resolve) => (this.resolveEnd = resolve));
  }

  /** False when this console may only watch. */
  get typing(): boolean {
    return this.terminal.access === 'type';
  }

  /** Sends what was typed; a watching console's input is denied by the daemon. */
  input(data: string): void {
    this.say({ v: PIPE_INTERFACE, type: 'input', data });
  }

  resize(size: TerminalSize): void {
    this.say({ v: PIPE_INTERFACE, type: 'resize', ...size });
  }

  /** Detaches; the terminal keeps running. */
  async detach(): Promise<AttachmentEnd> {
    if (!this.finished) {
      this.say({ v: PIPE_INTERFACE, type: 'detach' });
      this.end({ why: 'detached' });
      this.socket.end();
    }
    return this.ended;
  }

  /** A message after the screen. */
  received(message: HostSays): void {
    switch (message.type) {
      case 'output':
        this.emit('output', message.data);
        break;
      case 'resized':
        this.emit('resized', { cols: message.cols, rows: message.rows });
        break;
      case 'denied':
        this.emit('denied', message.why);
        break;
      case 'exit':
        this.end({
          exit: { code: message.code, signal: message.signal },
          why: `the program exited${message.code === null ? '' : ` with code ${message.code}`}`,
        });
        break;
      case 'closed':
        this.end({ why: message.why });
        break;
      default:
        break;
    }
  }

  end(end: AttachmentEnd): void {
    if (this.finished) return;
    this.finished = end;
    this.emit('end', end);
    this.resolveEnd(end);
  }

  private say(message: ConsoleSays): void {
    if (this.finished || this.socket.destroyed || this.socket.writableEnded) return;
    this.socket.write(`${JSON.stringify(message)}\n`);
  }
}

/**
 * Attaches to `terminal` at the console's `size`; resolves once its screen has come. Output after
 * that is emitted as `output`; nothing between the screen and the first listener is lost, since
 * it's emitted only after this resolves.
 */
export function attachTerminal(
  address: string,
  options: { terminal: string; caller: ConsoleCaller } & TerminalSize,
  timeoutMs = 15_000,
): Promise<TerminalAttachment> {
  return new Promise((resolve, reject) => {
    let attached: TerminalListing | undefined;
    let attachment: TerminalAttachment | undefined;
    /** Messages after the screen, until whoever attached has had a chance to listen. */
    let early: HostSays[] | undefined;
    let settled = false;
    const fail = (why: string): void => {
      if (settled) {
        // After whatever came before it, an exit among them.
        setImmediate(() => attachment?.end({ why }));
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new AppError(why));
    };
    const timer = setTimeout(
      () => fail(`the daemon didn't send the terminal's screen within ${timeoutMs / 1000} s`),
      timeoutMs,
    );
    const socket = connect(
      address,
      {
        v: PIPE_INTERFACE,
        type: 'attach',
        terminal: options.terminal,
        cols: options.cols,
        rows: options.rows,
        ...options.caller,
      },
      (message) => {
        if (early) {
          early.push(message);
          return;
        }
        if (attachment) {
          attachment.received(message);
          return;
        }
        if (message.type === 'refused' || message.type === 'closed') {
          fail(message.why);
        } else if (message.type === 'exit') {
          fail('the program exited before its screen came');
        } else if (message.type === 'attached') {
          attached = message.terminal;
        } else if (message.type === 'screen' && attached) {
          settled = true;
          clearTimeout(timer);
          attachment = new TerminalAttachment(socket, attached, {
            data: message.data,
            cols: message.cols,
            rows: message.rows,
          });
          early = [];
          resolve(attachment);
          // Listeners are added once the caller has it; then what came meanwhile is handed on.
          setImmediate(() => {
            const waiting = early ?? [];
            early = undefined;
            for (const one of waiting) attachment!.received(one);
          });
        }
      },
      (why) => fail(why),
    );
  });
}
