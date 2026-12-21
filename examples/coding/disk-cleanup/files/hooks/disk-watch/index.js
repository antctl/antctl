// The disk-cleanup process's step after events: a worktree the cleanup job couldn't remove, or a task
// waiting for disk, becomes a message to the process saying what and where, so it fires once per event.
export function after(event, ctx) {
  const body = event.body ?? {};
  const to = typeof ctx.settings?.to === 'string' ? ctx.settings.to : 'process:disk-cleanup';
  const text = (key, fallback) => (typeof body[key] === 'string' ? body[key] : fallback);
  const what =
    event.type === 'disk.stuck'
      ? `worktree ${text('path', 'unknown')} couldn't be removed: ${text('why', 'no reason given')}`
      : `task ${text('task', 'unknown')} waits for disk`;
  return { actions: [{ type: 'message', to, text: `${event.type}: ${what} (row ${event.id})` }] };
}
