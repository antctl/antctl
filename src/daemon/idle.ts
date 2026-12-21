// The idle stop's words (P30 point 6): what `assign` says after it started the background helper.

/** The flag a daemon started for you carries, so it stops itself when quiet. */
export const IDLE_FLAG = '--idle-stop';

/**
 * What `assign` prints after it started the background helper, in plain words: when it stops.
 * `minutes` is `daemon_idle_stop` (`(await ctx.settings()).daemon.idleStopMinutes`); 0 means it
 * keeps running.
 */
export function daemonStartedLine(minutes: number): string {
  if (minutes <= 0) return 'started the background helper; it keeps running until you stop it';
  return `started the background helper; it stops after ${minutes} quiet minute${minutes === 1 ? '' : 's'}`;
}
