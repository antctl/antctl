import { ModHost } from '../host/client.js';
import { allowedEnvironment } from '../proc/env.js';
import type { Settings } from '../settings/settings.js';
import type { Context } from './context.js';

/**
 * Runs `fn` with a modification host that starts on its first call and stops when `fn` ends: with
 * the daemon off, a command runs its own short-lived host (ADR-0010). The host gets only the
 * allow-listed environment; part logs show on stderr with `--debug`.
 */
export async function withHost<T>(
  ctx: Context,
  fn: (host: ModHost) => Promise<T>,
  settings?: Settings,
): Promise<T> {
  const use = settings ?? (await ctx.settings());
  const host = new ModHost({
    env: allowedEnvironment(use.runs.baseEnvironment, ctx.io.env),
    callTimeoutMs: use.modifications.callTimeoutMs,
    onLog: (level, text, part) => {
      if (ctx.debug) ctx.io.stderr(`${level}: ${part ?? 'host'}: ${text}\n`);
    },
  });
  try {
    return await fn(host);
  } finally {
    await host.stop();
  }
}
