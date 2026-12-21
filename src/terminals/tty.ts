// Your terminal attached to one of the daemon's terminals (FR-14.02, FR-17.02; ADR-0032 point 2;
// P12 phase 2): its screen is drawn, the keys you press go to the program as they are (raw mode),
// your terminal's size follows yours, and the detach key (Ctrl+]) leaves it running. Whatever
// happens, your terminal is given back as it was: raw mode off, and the modes the program turned
// on (the other screen, mouse reports, pasting, the cursor hidden) turned off.
import { COMMAND } from '../name.js';
import { attachTerminal, type ConsoleCaller } from './client.js';
import type { TerminalExit } from './host.js';
import { RESET_MODES } from './modes.js';

/** The key that detaches: Ctrl+] (0x1d), as telnet's escape. */
export const DETACH_KEY = '\u001d';
export const DETACH_KEY_NAME = 'Ctrl+]';

/**
 * Whether a control sequence (`ESC [ params final`) is Ctrl and `char` as your terminal may send it
 * besides the plain byte: Windows' key-event form (win32-input-mode, `Vk;Sc;Uc;Kd;Cs;Rc _` with the
 * control character pressed, e.g. 29 for Ctrl+]), which Windows Terminal sends once a program in a
 * Windows pseudo-terminal asked for it; the kitty keyboard form (e.g. `93;5 u`); and xterm's
 * modifyOtherKeys form (e.g. `27;5;93 ~`).
 */
function isCtrlSequence(char: string, params: string, final: string | undefined): boolean {
  const control = String(char.toUpperCase().charCodeAt(0) & 0x1f);
  const code = String(char.charCodeAt(0));
  if (final === '_') {
    const fields = params.split(';');
    return fields.length === 6 && fields[2] === control && fields[3] === '1';
  }
  if (final === 'u') return params === `${code};5` || params === `${code};5:1`;
  if (final === '~') return params === `27;5;${code}`;
  return false;
}

const PARAM_CHARS = new Set('0123456789;:');

/**
 * Where Ctrl and `char` (a letter, or one of `] \ ^ _`) is in what was typed, in any of the forms
 * above; -1 when it isn't there. The console's key into and out of the main session may be another
 * Ctrl key than the detach key (P12 phase 7).
 */
export function ctrlKeyAt(typed: string, char: string): number {
  const plain = typed.indexOf(String.fromCharCode(char.toUpperCase().charCodeAt(0) & 0x1f));
  let from = 0;
  for (;;) {
    const at = typed.indexOf('\u001b[', from);
    if (at < 0 || (plain >= 0 && at > plain)) return plain;
    let end = at + 2;
    while (end < typed.length && PARAM_CHARS.has(typed[end]!)) end++;
    if (isCtrlSequence(char, typed.slice(at + 2, end), typed[end])) return at;
    from = end;
  }
}

/** Where the detach key is in what was typed, in any of its forms; -1 when it isn't there. */
export function detachAt(typed: string): number {
  return ctrlKeyAt(typed, ']');
}

/** What of your terminal's input an attach needs. */
export interface TtyInput {
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** What of your terminal's output an attach needs. */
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

/** How an attach ended: you detached, the program exited, or the daemon let go. */
export type TtyEnd =
  { how: 'detached' } | { how: 'exited'; exit: TerminalExit } | { how: 'closed'; why: string };

/** Clears the screen and puts the cursor home, so the screen drawn lands where it was drawn. */
const CLEAR = '\u001b[0m\u001b[H\u001b[2J';
const ALT_ON = '\u001b[?1049h';
const ALT_OFF = '\u001b[?1049l';

/** The title your terminal shows while attached. */
function title(text: string): string {
  return `\u001b]0;${text}\u0007`;
}

/** Your terminal's size, or 80×24 when it doesn't say. */
export function sizeOf(output: TtyOutput): { cols: number; rows: number } {
  const clamp = (n: number | undefined, fallback: number) =>
    n !== undefined && Number.isFinite(n) && n >= 1 ? Math.min(1000, Math.floor(n)) : fallback;
  return { cols: clamp(output.columns, 80), rows: clamp(output.rows, 24) };
}

/**
 * Attaches your terminal to `terminal` on the daemon's pipe at `address` until you detach, the
 * program exits or the daemon lets go; `label` names it in your terminal's title.
 */
export async function attachYourTerminal(
  address: string,
  options: { terminal: string; caller: ConsoleCaller; label: string },
  tty: YourTerminal,
): Promise<TtyEnd> {
  const { input, output } = tty;
  const attachment = await attachTerminal(address, {
    terminal: options.terminal,
    caller: options.caller,
    ...sizeOf(output),
  });
  /** Whether the program's screen is on the other screen now, so leaving it goes back. */
  let alt = false;
  const track = (data: string): void => {
    const on = data.lastIndexOf(ALT_ON);
    const off = data.lastIndexOf(ALT_OFF);
    if (on > off) alt = true;
    else if (off > on) alt = false;
  };
  const draw = (data: string): void => {
    track(data);
    output.write(data);
  };
  output.write(title(`${options.label} (${DETACH_KEY_NAME} detaches)`) + CLEAR);
  draw(attachment.screen.data);
  attachment.on('output', draw);
  const typed = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const at = detachAt(text);
    if (at < 0) {
      attachment.input(text);
      return;
    }
    if (at > 0) attachment.input(text.slice(0, at));
    void attachment.detach();
  };
  const resized = (): void => attachment.resize(sizeOf(output));
  const wasRaw = input.isRaw === true;
  input.setRawMode?.(true);
  input.on('data', typed);
  input.resume();
  output.on('resize', resized);
  const end = await attachment.ended;
  input.off('data', typed);
  output.off('resize', resized);
  // The modes off before raw mode ends: behind Windows' pseudo-terminal, a mode switch written
  // after it never reaches your terminal (P14 phase 1).
  output.write(`${alt ? ALT_OFF : ''}${RESET_MODES}${title(COMMAND)}\r\n`);
  input.setRawMode?.(wasRaw);
  input.pause();
  if (end.why === 'detached') return { how: 'detached' };
  if (end.exit) return { how: 'exited', exit: end.exit };
  return { how: 'closed', why: end.why };
}
