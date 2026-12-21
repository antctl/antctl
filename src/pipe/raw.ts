// A call on the local pipe with nothing but node:net: the thin client and `wait` speak the
// daemon's `ping`, `command` and `wait` calls through it without loading valibot or the ledger.
// The framing is the pipe's own: one request line, one reply line, one connection per call (see
// the top of `daemon/commands.ts` for the shapes).
import net from 'node:net';

/** The pipe's interface version; version 2 has the console messages (ADR-0032 point 2). */
export const PIPE_INTERFACE = 2;

/** The longest request or reply a pipe reads; a report is a few lines. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/** The longest reply to a `command` or `wait` call; a longer one is answered `fallback`. */
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/** What a raw call came to: the reply, or why none came. */
export type RawResult =
  | { ok: true; reply: Record<string, unknown> }
  | { ok: false; why: 'connect' | 'timeout' | 'closed' | 'invalid' | 'aborted' };

export interface RawOptions {
  /** How long the connection may take; a dead or hung pipe fails after it. */
  connectMs: number;
  /** How long the answer may take once connected; none (or 0) waits for it. */
  answerMs?: number;
  /** Ends the call early (`aborted`). */
  signal?: AbortSignal;
}

/** Sends `request` as one line to the pipe at `address` and returns its one-line reply. */
export function rawCall(address: string, request: object, options: RawOptions): Promise<RawResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let connected = false;
    let timer: NodeJS.Timeout | undefined = setTimeout(
      () => finish({ ok: false, why: 'connect' }),
      options.connectMs,
    );
    const finish = (result: RawResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(result);
    };
    const onAbort = (): void => finish({ ok: false, why: 'aborted' });
    const socket = net.createConnection(address, () => {
      connected = true;
      if (timer) clearTimeout(timer);
      timer =
        options.answerMs !== undefined && options.answerMs > 0
          ? setTimeout(() => finish({ ok: false, why: 'timeout' }), options.answerMs)
          : undefined;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('error', () => finish({ ok: false, why: connected ? 'closed' : 'connect' }));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES + 1024) {
        finish({ ok: false, why: 'invalid' });
        return;
      }
      chunks.push(chunk);
      if (!chunk.includes(0x0a)) return;
      try {
        const line = Buffer.concat(chunks).toString('utf8').split('\n', 1)[0]!;
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          finish({ ok: false, why: 'invalid' });
        } else finish({ ok: true, reply: parsed as Record<string, unknown> });
      } catch {
        finish({ ok: false, why: 'invalid' });
      }
    });
    socket.on('close', () => finish({ ok: false, why: 'closed' }));
  });
}

/**
 * Pings the daemon on its pipe: its build and pid when it answers `pong` within the deadlines,
 * otherwise undefined. A daemon from before the ping answers a refusal, which is undefined too.
 */
export async function pingPipe(
  address: string,
  options: RawOptions,
): Promise<{ build: string; pid: number } | undefined> {
  const result = await rawCall(address, { v: PIPE_INTERFACE, type: 'ping' }, options);
  if (!result.ok) return undefined;
  const { type, build, pid } = result.reply;
  return type === 'pong' && typeof build === 'string' && typeof pid === 'number'
    ? { build, pid }
    : undefined;
}
