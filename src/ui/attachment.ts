// What the UI needs of an attachment to a daemon's terminal (`TerminalAttachment`): watch only.
import type { AttachmentEnd } from '../terminals/client.js';
import type { TerminalSize } from '../terminals/host.js';

export interface PaneAttachment {
  readonly screen: { data: string } & TerminalSize;
  on(event: 'output', listener: (data: string) => void): unknown;
  on(event: 'end', listener: (end: AttachmentEnd) => void): unknown;
  detach(): Promise<AttachmentEnd>;
}
