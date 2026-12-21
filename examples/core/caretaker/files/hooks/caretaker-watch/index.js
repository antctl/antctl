// The caretaker's step after events: a pool's threshold or freed row becomes a message to the
// caretaker process, naming the event and the pool, so the process fires once per event.
export function after(event, ctx) {
  const body = event.body ?? {};
  const pool = typeof body.pool === 'string' ? body.pool : 'unknown';
  const percent = typeof body.percent === 'number' ? ` at ${body.percent}%` : '';
  const to = typeof ctx.settings?.to === 'string' ? ctx.settings.to : 'process:caretaker';
  return {
    actions: [
      { type: 'message', to, text: `${event.type} for pool ${pool}${percent} (row ${event.id})` },
    ],
  };
}
