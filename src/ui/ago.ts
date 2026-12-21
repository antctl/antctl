/** How long ago `iso` was: `<1m ago`, `5m ago`, `2h ago`, `3d ago`. Kept apart from the UI's model so a plain command can show it without loading the UI's tree. */
export function agoText(iso: string | null, now: string): string {
  if (iso === null) return '';
  const ms = Date.parse(now) - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return '<1m ago';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}
