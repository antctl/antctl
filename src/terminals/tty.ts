// What the UI takes of your terminal: its keyboard and its screen.

/** What of your terminal's input is needed. */
export interface TtyInput {
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** What of your terminal's output is needed. */
export interface TtyOutput {
  columns?: number;
  rows?: number;
  write(text: string): unknown;
  on(event: 'resize', listener: () => void): unknown;
  off(event: 'resize', listener: () => void): unknown;
}

/** Your terminal: its keyboard and its screen. */
export interface YourTerminal {
  input: TtyInput;
  output: TtyOutput;
}
