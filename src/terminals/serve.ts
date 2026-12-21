// Consoles on the daemon's pipe (ADR-0032 point 2; P12 phases 1 and 2). A console lists the
// terminals, or attaches to one: it gets the current screen, then the output as it comes, and sends
// what's typed, its size and `detach`. It may also ask for a space's main session (`desk`): the
// daemon's desk keeper opens it in a terminal, or finds the live one, and the answer names it.
// Who may do what:
// - a main session's terminal (`desk`) is yours: only a caller outside every run opens one,
//   attaches to it and types into it;
// - an agent run's terminal (`run`) is for watching: anyone on the pipe may attach, nobody types.
// The caller is told apart as every `antctl` call is (ADR-0023): a run token makes it that run's
// call, an unknown or revoked one is refused, and a call without one is inside a run when its
// parents hold a running run's agent or launcher. The pipe is open to your OS user only, and the
// pid is the console's own word, as a call's process tree is today: it keeps agents from typing into
// your session by mistake, not one set on it (ADR-0023 "Risks").
import type net from 'node:net';
import * as v from 'valibot';
import { CALL_EVENTS, WORK_EVENTS, tokenHash, type Ledger } from '../ledger/ledger.js';
import { START_TIME_TOLERANCE_MS } from '../proc/start-time.js';
import type { ProcessInfo } from '../proc/tree.js';
import {
  ConsoleCallSchema,
  ConsoleSaysSchema,
  LineReader,
  MAX_MESSAGE_BYTES,
  PIPE_INTERFACE,
  type ConsoleCall,
  type HostSays,
  type TerminalAccess,
  type TerminalListing,
} from '../pipe/protocol.js';
import type {
  Attachment,
  HostedTerminal,
  TerminalHost,
  TerminalInfo,
  TerminalKind,
  TerminalSize,
} from './host.js';

/** A console that falls this far behind its socket is let go rather than buffered without end. */
const MAX_BEHIND_BYTES = 16 * 1024 * 1024;

/** An attached console: its terminal, whether it may type, and its size. */
interface Following {
  terminal: HostedTerminal;
  typing: boolean;
  size: TerminalSize;
}

/** Where a caller is: outside every run (`run` null), or inside run `run`. */
type Place = { run: string | null } | { refused: string };

/** A console's first line, when `line` is one. */
export function consoleCallOf(line: string): ConsoleCall | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const call = v.safeParse(ConsoleCallSchema, parsed);
  return call.success ? call.output : undefined;
}

/** What a caller at `place` may do with a terminal of `kind`. */
export function accessOf(kind: TerminalKind, inside: string | null): TerminalAccess {
  if (kind === 'run') return 'watch';
  return inside === null ? 'type' : 'none';
}

function send(socket: net.Socket, message: HostSays): void {
  if (socket.destroyed || socket.writableEnded) return;
  socket.write(`${JSON.stringify(message)}\n`);
  if (socket.writableLength > MAX_BEHIND_BYTES) {
    const closed: HostSays = {
      v: PIPE_INTERFACE,
      type: 'closed',
      why: 'this console fell too far behind the terminal; attach again',
    };
    socket.end(`${JSON.stringify(closed)}\n`);
  }
}

function finish(socket: net.Socket, message: HostSays): void {
  if (socket.destroyed || socket.writableEnded) return;
  socket.end(`${JSON.stringify(message)}\n`);
}

export class TerminalServer {
  /** Every console connection, so the pipe closing lets each go. */
  private readonly sockets = new Set<net.Socket>();

  constructor(
    private readonly host: TerminalHost,
    private readonly ledger: Ledger,
    private readonly chainOf: (pid: number) => Promise<ProcessInfo[]>,
  ) {}

  /** Serves a console whose first line was `call`; `rest` is what came after that line. */
  serve(socket: net.Socket, call: ConsoleCall, rest: string): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.removeAllListeners('data');
    // Nothing more is read until the console is attached.
    let early = rest;
    const hold = (chunk: string): void => void (early += chunk);
    socket.on('data', hold);
    void this.answer(socket, call).then(
      (attached) => {
        socket.off('data', hold);
        if (attached) this.follow(socket, attached, early);
      },
      (error: unknown) => {
        socket.off('data', hold);
        finish(socket, {
          v: PIPE_INTERFACE,
          type: 'refused',
          why: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }

  /** Lets every console go: the daemon is stopping. */
  closeAll(why: string): void {
    for (const socket of this.sockets) {
      finish(socket, { v: PIPE_INTERFACE, type: 'closed', why });
      socket.destroySoon();
    }
  }

  private listing(info: TerminalInfo, inside: string | null): TerminalListing {
    return { ...info, access: accessOf(info.kind, inside) };
  }

  /** Answers the first line; for an attach, what to follow. */
  private async answer(socket: net.Socket, call: ConsoleCall): Promise<Following | undefined> {
    const refuse = (why: string): undefined => {
      finish(socket, { v: PIPE_INTERFACE, type: 'refused', why });
      return undefined;
    };
    const place = await this.placeOf(call);
    if ('refused' in place) return refuse(place.refused);
    const state = this.host.state;
    if (call.type === 'terminals') {
      finish(socket, {
        v: PIPE_INTERFACE,
        type: 'terminals',
        on: state.on,
        ...(state.on ? {} : { why: state.why }),
        terminals: this.host.list().map((info) => this.listing(info, place.run)),
      });
      return undefined;
    }
    if (!state.on) return refuse(`the terminal host is off: ${state.why}`);
    const terminal = this.host.get(call.terminal);
    if (!terminal || terminal.done) return refuse(`there's no live terminal ${call.terminal}`);
    const access = accessOf(terminal.kind, place.run);
    if (access === 'none') {
      const why = `terminal ${terminal.id} is a main session's: only you, outside every run, attach to it (the caller is inside run ${place.run})`;
      await this.ledger
        .append({
          type: CALL_EVENTS.refused,
          body: { run: place.run, command: 'attach', pid: call.pid, why },
        })
        .catch(() => undefined);
      return refuse(why);
    }
    return { terminal, typing: access === 'type', size: { cols: call.cols, rows: call.rows } };
  }

  /** The attached console: the screen, the output, and what it sends. */
  private follow(socket: net.Socket, { terminal, typing, size }: Following, early: string): void {
    // The console left while it was being answered.
    if (socket.destroyed || socket.writableEnded) return;
    let attachment: Attachment;
    try {
      attachment = terminal.attach(
        {
          screen: (data, size) =>
            send(socket, { v: PIPE_INTERFACE, type: 'screen', data, ...size }),
          output: (data) => send(socket, { v: PIPE_INTERFACE, type: 'output', data }),
          resized: (size) => send(socket, { v: PIPE_INTERFACE, type: 'resized', ...size }),
          exited: (exit) => finish(socket, { v: PIPE_INTERFACE, type: 'exit', ...exit }),
        },
        { ...size, typing },
      );
    } catch (error) {
      finish(socket, {
        v: PIPE_INTERFACE,
        type: 'refused',
        why: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    // Its screen follows once the emulator has caught up.
    send(socket, {
      v: PIPE_INTERFACE,
      type: 'attached',
      terminal: { ...terminal.info(), access: typing ? 'type' : 'watch' },
    });
    socket.once('close', () => attachment.detach());
    const deny = (why: string) => send(socket, { v: PIPE_INTERFACE, type: 'denied', why });
    const reader = new LineReader((line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        deny("a line that isn't JSON");
        return;
      }
      const message = v.safeParse(ConsoleSaysSchema, parsed);
      if (!message.success) {
        deny("a message this pipe doesn't take while attached");
        return;
      }
      const said = message.output;
      if (said.type === 'detach') {
        attachment.detach();
        socket.end();
        return;
      }
      try {
        if (said.type === 'input') attachment.input(said.data);
        else attachment.resize({ cols: said.cols, rows: said.rows });
      } catch (error) {
        deny(error instanceof Error ? error.message : String(error));
      }
    }, MAX_MESSAGE_BYTES);
    socket.on('data', (chunk: string) => {
      if (!reader.push(chunk)) {
        finish(socket, {
          v: PIPE_INTERFACE,
          type: 'closed',
          why: `a line longer than ${MAX_MESSAGE_BYTES} bytes`,
        });
      }
    });
    if (early !== '') reader.push(early);
  }

  /** Whether the caller is inside a run, as ADR-0023 tells it; or why it's refused. */
  private async placeOf(call: ConsoleCall): Promise<Place> {
    if (call.token !== undefined && call.token !== '') {
      const identity = await this.ledger.verifyToken(call.token);
      if (identity) return { run: identity.run };
      await this.ledger
        .append({
          type: WORK_EVENTS.tokenRefused,
          body: { hash: tokenHash(call.token).slice(0, 12), why: 'unknown or revoked' },
        })
        .catch(() => undefined);
      return { refused: "the run token isn't valid: it's unknown, or its run's turn is over" };
    }
    const running = (await this.ledger.runningRuns()).filter(
      (run) => run.process !== null || run.launcher !== null,
    );
    if (running.length === 0) return { run: null };
    let chain: ProcessInfo[];
    try {
      chain = await this.chainOf(call.pid);
    } catch (error) {
      return {
        refused: `couldn't read the parents of pid ${call.pid} to tell whether a run is calling: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const run = running.find((candidate) =>
      chain.some((parent) =>
        [candidate.process, candidate.launcher].some(
          (known) =>
            known !== null &&
            parent.pid === known.pid &&
            Math.abs(parent.startedAt - known.startedAt) <= START_TIME_TOLERANCE_MS,
        ),
      ),
    );
    return { run: run?.id ?? null };
  }
}
