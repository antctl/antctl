// The settings watch's step: an agent.mismatch row becomes a message to the settings-watch process,
// naming the agent, the file and the row, so the process fires once per row.
export function after(event, ctx) {
  const body = event.body ?? {};
  const target = typeof body.target === 'string' ? body.target : 'an agent';
  const file = typeof body.file === 'string' ? body.file : 'its settings file';
  const to = typeof ctx.settings?.to === 'string' ? ctx.settings.to : 'process:settings-watch';
  return {
    actions: [
      {
        type: 'message',
        to,
        text: `agent.mismatch: ${file} of ${target} differs from the ledger (row ${event.id})`,
      },
    ],
  };
}
