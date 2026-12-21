// What the UI needs of an attachment to a daemon's terminal (`TerminalAttachment`): watch only.
import type { AttachmentEnd } from '../terminals/client.js';
import type { TerminalSize } from '../terminals/host.js';

export interface PaneAttachment {
  readonly screen: { data: string } & TerminalSize;
  readonly typing: boolean;
  on(event: 'output', listener: (data: string) => void): unknown;
  on(event: 'resized', listener: (size: TerminalSize) => void): unknown;
  on(event: 'end', listener: (end: AttachmentEnd) => void): unknown;
  input(data: string): void;
  resize(size: TerminalSize): void;
  detach(): Promise<AttachmentEnd>;
}
