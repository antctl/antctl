// The modification host (ADR-0010): a child process that loads parts' modules by their manifest's
// `entry` and answers calls over JSON lines on stdio, interface version 1. Part code runs only
// here, never in the harness's own process. Anything a part prints is sent back as a log line, so
// stdout carries nothing but messages.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import {
  HOST_INTERFACE,
  notPlainData,
  type CallMessage,
  type ErrorCode,
  type HostMessage,
  type LogLevel,
} from './protocol.js';

const write = process.stdout.write.bind(process.stdout);
const current = new AsyncLocalStorage<string>();

function send(message: HostMessage): void {
  write(`${JSON.stringify(message)}\n`);
}

function log(level: LogLevel, text: string): void {
  const part = current.getStore();
  send({ v: HOST_INTERFACE, type: 'log', level, text, ...(part ? { part } : {}) });
}

// Whatever a part prints becomes a log line.
console.log = (...args: unknown[]) => log('info', format(...args));
console.info = console.log;
console.debug = (...args: unknown[]) => log('debug', format(...args));
console.warn = (...args: unknown[]) => log('warn', format(...args));
console.error = (...args: unknown[]) => log('error', format(...args));
process.stdout.write = ((chunk: unknown) => {
  log('info', String(chunk).replace(/\n$/, ''));
  return true;
}) as typeof process.stdout.write;
process.on('uncaughtException', (error) =>
  log('error', `uncaught: ${error.stack ?? error.message}`),
);
process.on('unhandledRejection', (reason) =>
  log('error', `unhandled rejection: ${String(reason)}`),
);

function fail(id: string, code: ErrorCode, message: string, loading = false): void {
  send({ v: HOST_INTERFACE, type: 'error', id, code, message, ...(loading ? { loading } : {}) });
}

/** Network errors a part may throw: something outside it is missing (ADR-0010 point 6). */
const NETWORK_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * True when a part's error says something outside it is missing: it set `unavailable` on the error
 * (a network, a login, quota), or it's a network error, itself or as its cause.
 */
function isUnavailable(error: unknown): boolean {
  for (let at = error, depth = 0; at && typeof at === 'object' && depth < 3; depth++) {
    const one = at as { unavailable?: unknown; code?: unknown; cause?: unknown };
    if (one.unavailable === true) return true;
    if (typeof one.code === 'string' && NETWORK_CODES.has(one.code)) return true;
    at = one.cause;
  }
  return false;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function handle(call: CallMessage): Promise<void> {
  let module: Record<string, unknown>;
  try {
    module = (await import(pathToFileURL(call.entry).href)) as Record<string, unknown>;
  } catch (error) {
    fail(call.id, 'threw', `loading ${call.part} failed: ${messageOf(error)}`, true);
    return;
  }
  if (call.list === true) {
    const names = Object.keys(module).filter((name) => typeof module[name] === 'function');
    send({ v: HOST_INTERFACE, type: 'result', id: call.id, value: names });
    return;
  }
  const fn = module[call.fn];
  if (typeof fn !== 'function') {
    const message = `${call.part} has no function ${call.fn}`;
    send({
      v: HOST_INTERFACE,
      type: 'error',
      id: call.id,
      code: 'not-found',
      message,
      missing: true,
    });
    return;
  }
  let value: unknown;
  try {
    value = await (fn as (...args: unknown[]) => unknown)(...call.args);
  } catch (error) {
    if (isUnavailable(error)) {
      fail(
        call.id,
        'unavailable',
        `${call.part} ${call.fn}: something it needs is unavailable: ${messageOf(error)}`,
      );
    } else {
      fail(call.id, 'threw', `${call.part} ${call.fn} threw: ${messageOf(error)}`);
    }
    return;
  }
  const problem = value === undefined ? 'it returned nothing' : notPlainData(value, `the result`);
  if (problem) {
    fail(call.id, 'bad-result', `${call.part} ${call.fn}: ${problem}`);
    return;
  }
  send({ v: HOST_INTERFACE, type: 'result', id: call.id, value });
}

function isCall(message: unknown): message is CallMessage {
  const m = message as Partial<CallMessage> | null;
  return (
    m !== null &&
    typeof m === 'object' &&
    m.type === 'call' &&
    typeof m.id === 'string' &&
    typeof m.part === 'string' &&
    typeof m.entry === 'string' &&
    typeof m.fn === 'string' &&
    Array.isArray(m.args)
  );
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    log('error', `not a JSON message: ${line.slice(0, 200)}`);
    return;
  }
  const { v, id } = (message ?? {}) as { v?: unknown; id?: unknown };
  if (v !== HOST_INTERFACE) {
    if (typeof id === 'string')
      fail(id, 'not-found', `this host speaks interface ${HOST_INTERFACE}, not ${String(v)}`);
    else log('error', `a message for interface ${String(v)}; this host speaks ${HOST_INTERFACE}`);
    return;
  }
  if (!isCall(message)) {
    log('error', `not a call: ${line.slice(0, 200)}`);
    return;
  }
  void current.run(message.part, () => handle(message));
});
// The host ends when the harness closes its stdin.
