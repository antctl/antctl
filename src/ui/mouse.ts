// The mouse in the UI (DESIGN A10 "The mouse", FR-17.23, FR-17.06; ADR-0033 point 11; P14
// phase 3). Ink drops every escape sequence it can't name as a key, mouse reports and focus events
// among them, so the UI reads its terminal through a filter in front of Ink's reads: mouse
// reports and focus events come out as events, whole even when split across reads and never inside
// a paste, and everything else goes on to Ink unchanged. The UI asks your terminal for the
// reports it wants and turns them all off on every way out (the same resets the terminals use).
import { MOUSE_OFF, modesChange, RESET_MODES, type MouseModes } from '../terminals/modes.js';

/** Which button a report is about; `none` for a move with no button held. */
export type MouseButton =
  'left' | 'middle' | 'right' | 'wheelUp' | 'wheelDown' | 'wheelLeft' | 'wheelRight' | 'none';

/** One mouse report: the button, pressed, released or moved, at a cell counted from 1. */
export interface MouseEvent {
  button: MouseButton;
  action: 'press' | 'release' | 'move';
  /** The column and row, from 1. */
  x: number;
  y: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

/** What the filter takes out of your terminal's input. */
export type TerminalEvent =
  | { kind: 'mouse'; event: MouseEvent }
  | { kind: 'focus'; focused: boolean }
  /** Your terminal's answer to what its background colour is, and to what it is (`ESC [ c`). */
  | { kind: 'background'; color: string }
  | { kind: 'device' };

const BUTTONS: readonly MouseButton[] = ['left', 'middle', 'right', 'none'];
const WHEELS: readonly MouseButton[] = ['wheelUp', 'wheelDown', 'wheelLeft', 'wheelRight'];

/** Whether `button` is a turn of the wheel. */
export function isWheel(button: MouseButton): boolean {
  return WHEELS.includes(button);
}

/** A report's button code (`Cb`) read: the button, whether it's a move, and the keys held. */
function fromCode(code: number, released: boolean, x: number, y: number): MouseEvent {
  const low = code & 3;
  const wheel = (code & 64) !== 0;
  const moved = (code & 32) !== 0;
  return {
    button: wheel ? WHEELS[low]! : BUTTONS[low]!,
    action: moved ? 'move' : released ? 'release' : 'press',
    x,
    y,
    shift: (code & 4) !== 0,
    alt: (code & 8) !== 0,
    ctrl: (code & 16) !== 0,
  };
}

const ESC = '\u001b';
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
/** A report in the extended encoding (`?1006`): `ESC [ < Cb ; x ; y M` (press) or `m` (release). */
const SGR = new RegExp(`${ESC}\\[<(\\d+);(\\d+);(\\d+)([Mm])`, 'y');
/** The start of one, cut off at the end of a read. */
const SGR_START = new RegExp(`^${ESC}\\[<[\\d;]*$`);
/** The terminal's answers to the UI's questions: its background (OSC 11), and what it is. */
// eslint-disable-next-line no-control-regex
const BACKGROUND = /\u001b\]11;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/y;
// eslint-disable-next-line no-control-regex
const DEVICE = /\u001b\[\?[\d;]*c/y;
/** The start of one of them, cut off at the end of a read. */
// eslint-disable-next-line no-control-regex
const REPLY_START = /^\u001b(?:\](?:1(?:1(?:;[^\u0007\u001b]{0,64}\u001b?)?)?)?|\[\?[\d;]*)$/;

/** The longest end of `text` that's the start of `marker`, so a marker split across reads is kept. */
function splitTail(text: string, marker: string): number {
  for (let n = Math.min(marker.length - 1, text.length); n > 0; n--) {
    if (marker.startsWith(text.slice(text.length - n))) return n;
  }
  return 0;
}

/**
 * Takes mouse reports and focus events out of what's read from your terminal: `push` returns the
 * rest, unchanged, and hands each event taken to `emit`. A report cut off at the end of a read is
 * kept for the next; nothing between a paste's markers is read as a report.
 */
export class InputFilter {
  private carry = '';
  private pasting = false;
  /** The terminal was asked something, so the start of its answer is kept until the rest comes. */
  replies = false;
  /** While the answer is due at any moment, a lone `ESC` at the end is taken for its start. */
  asking = false;

  constructor(private readonly emit: (event: TerminalEvent) => void) {}

  push(chunk: string): string {
    const text = this.carry + chunk;
    this.carry = '';
    let out = '';
    let at = 0;
    while (at < text.length) {
      if (this.pasting) {
        const end = text.indexOf(PASTE_END, at);
        if (end < 0) {
          const keep = splitTail(text.slice(at), PASTE_END);
          out += text.slice(at, text.length - keep);
          this.carry = text.slice(text.length - keep);
          return out;
        }
        out += text.slice(at, end + PASTE_END.length);
        at = end + PASTE_END.length;
        this.pasting = false;
        continue;
      }
      const esc = text.indexOf(ESC, at);
      if (esc < 0) {
        out += text.slice(at);
        break;
      }
      out += text.slice(at, esc);
      if (text.startsWith(PASTE_START, esc)) {
        out += PASTE_START;
        at = esc + PASTE_START.length;
        this.pasting = true;
        continue;
      }
      BACKGROUND.lastIndex = esc;
      const background = BACKGROUND.exec(text);
      if (background) {
        this.emit({ kind: 'background', color: background[1]! });
        at = BACKGROUND.lastIndex;
        continue;
      }
      DEVICE.lastIndex = esc;
      if (DEVICE.exec(text)) {
        this.emit({ kind: 'device' });
        at = DEVICE.lastIndex;
        continue;
      }
      SGR.lastIndex = esc;
      const sgr = SGR.exec(text);
      if (sgr) {
        const [, code, x, y, final] = sgr;
        this.emit({
          kind: 'mouse',
          event: fromCode(Number(code), final === 'm', Number(x), Number(y)),
        });
        at = SGR.lastIndex;
        continue;
      }
      // The default encoding, from a terminal that doesn't take `?1006`: `ESC [ M` and three
      // bytes, each 32 more than its value; a release has no button (3).
      if (text.startsWith(`${ESC}[M`, esc) && text.length >= esc + 6) {
        const [code, x, y] = [...text.slice(esc + 3, esc + 6)].map((ch) => ch.charCodeAt(0) - 32);
        const released = (code! & 3) === 3 && (code! & 64) === 0 && (code! & 32) === 0;
        this.emit({ kind: 'mouse', event: fromCode(code!, released, x!, y!) });
        at = esc + 6;
        continue;
      }
      if (text.startsWith(`${ESC}[I`, esc) || text.startsWith(`${ESC}[O`, esc)) {
        this.emit({ kind: 'focus', focused: text[esc + 2] === 'I' });
        at = esc + 3;
        continue;
      }
      const rest = text.slice(esc);
      if (
        SGR_START.test(rest) ||
        (rest.startsWith(`${ESC}[M`) && rest.length < 6) ||
        // A lone `ESC` is a key: only what goes on as an answer does is kept.
        (this.replies && (rest.length > 1 ? REPLY_START.test(rest) : this.asking))
      ) {
        this.carry = rest;
        break;
      }
      out += ESC;
      at = esc + 1;
    }
    return out;
  }
}

/** What the UI reads your terminal through: the stream Ink reads with `read()`. */
export interface ReadableInput {
  read(size?: number): string | Buffer | null;
}

/** Where the UI writes the modes it asks for. */
export interface ModesOutput {
  write(text: string): unknown;
}

/**
 * The UI's mouse on your terminal: reads its input through an `InputFilter`, asks for the
 * modes the UI wants, and gives your terminal back with every mode off when it's disposed,
 * or when the process exits while modes are on.
 */
export class UiMouse {
  private readonly listeners = new Set<(event: TerminalEvent) => void>();
  private readonly filter = new InputFilter((event) => {
    for (const listener of this.listeners) listener(event);
  });
  private modes: MouseModes = MOUSE_OFF;
  /** Modes were turned on at some point, so closing writes the resets. */
  private used = false;
  private restoreRead: (() => void) | undefined;
  private readonly onExit = (): void => {
    if (this.modes.tracking !== 'none' || this.modes.focus) this.output.write(RESET_MODES);
  };

  constructor(
    input: ReadableInput,
    private readonly output: ModesOutput,
  ) {
    // The stream's own read is put back as it was: its own property, or its prototype's.
    const own = Object.prototype.hasOwnProperty.call(input, 'read');
    const original = input.read;
    input.read = (size?: number): string | Buffer | null => {
      const chunk = original.call(input, size);
      if (chunk === null) return null;
      return this.filter.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    };
    this.restoreRead = () => {
      if (own) input.read = original;
      else delete (input as Partial<ReadableInput>).read;
    };
    process.on('exit', this.onExit);
  }

  /** Says that your terminal was asked something, for as long as this reads it. */
  expectReplies(): void {
    this.filter.replies = true;
    this.filter.asking = true;
  }

  /** The wait for the answer is over: from here a lone `ESC` is a key again. */
  stopAsking(): void {
    this.filter.asking = false;
  }

  /** Listens to the mouse reports and focus events read; returns how to stop. */
  on(listener: (event: TerminalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Asks your terminal for `modes`, writing only what changes. */
  set(modes: MouseModes): void {
    this.write(modes);
  }

  /** Gives your terminal back: reads as before, and every mode off (the shared resets). */
  dispose(): void {
    this.restoreRead?.();
    this.restoreRead = undefined;
    process.off('exit', this.onExit);
    if (this.used) this.output.write(RESET_MODES);
    this.modes = MOUSE_OFF;
    this.listeners.clear();
  }

  private write(modes: MouseModes): void {
    const change = modesChange(this.modes, modes);
    this.modes = modes;
    if (change === '') return;
    if (modes.tracking !== 'none' || modes.focus) this.used = true;
    this.output.write(change);
  }
}
