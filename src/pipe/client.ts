// An `antctl` call's side of the local pipe (ADR-0012): one request, one reply.
import net from 'node:net';
import * as v from 'valibot';
import { AppError } from '../errors.js';
import { PIPE_ENV } from '../name.js';
import {
  MAX_MESSAGE_BYTES,
  PIPE_INTERFACE,
  PipeReplySchema,
  type PipeReply,
  type Call,
} from './protocol.js';

/** Sends `request` to the pipe at `address` and returns its reply. */
export function sendToPipe(address: string, request: Call, timeoutMs = 30_000): Promise<PipeReply> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (error: AppError | undefined, reply?: PipeReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(reply!);
    };
    const socket = net.createConnection(address, () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    const timer = setTimeout(
      () =>
        finish(new AppError(`the pipe in ${PIPE_ENV} didn't answer within ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    socket.setEncoding('utf8');
    socket.on('error', (error: NodeJS.ErrnoException) => {
      finish(
        new AppError(
          `nothing answers on the pipe in ${PIPE_ENV} (${error.code ?? error.message})`,
          {
            fix: "a run's calls work only while its turn lasts",
          },
        ),
      );
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        finish(new AppError('the pipe sent a reply too long to read'));
        return;
      }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, end));
      } catch {
        finish(new AppError("the pipe's reply isn't JSON"));
        return;
      }
      const reply = v.safeParse(PipeReplySchema, parsed);
      if (!reply.success) finish(new AppError("the pipe's reply isn't one this version reads"));
      else finish(undefined, reply.output);
    });
    socket.on('end', () => finish(new AppError('the pipe closed without a reply')));
  });
}

/** How long a poke waits for the daemon's answer. */
const POKE_TIMEOUT_MS = 2_000;

/**
 * Pokes the daemon on its pipe (P06 point 0.21), so it acts at once on what a command wrote; true
 * when it answered. Nothing answering is fine: the daemon's next cycle, or its next start, finds
 * the write anyway.
 */
export async function pokePipe(address: string): Promise<boolean> {
  try {
    return (await sendToPipe(address, { v: PIPE_INTERFACE, type: 'poke' }, POKE_TIMEOUT_MS)).ok;
  } catch {
    return false;
  }
}

/**
 * Asks the daemon on its pipe to stop (FR-11.31); true when it answered that it stops. Nothing
 * answering (a daemon that hangs, or one from before this call) gives false.
 */
export async function stopPipe(address: string, timeoutMs = 5_000): Promise<boolean> {
  try {
    return (await sendToPipe(address, { v: PIPE_INTERFACE, type: 'stop' }, timeoutMs)).ok;
  } catch {
    return false;
  }
}
