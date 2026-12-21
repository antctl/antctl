// The terminal host's packages (ADR-0032 point 3), loaded in one place: the pseudo-terminal, the
// only native code the app uses (ADR-0003), and the headless emulator with its serializer, all
// with a dynamic import, so a missing or broken binary turns the terminal host off with a reason
// instead of crashing the daemon (ADR-0032 point 4). Nothing else imports these packages. A
// console loads the emulator alone (`loadScreenKit`) for its own copy of a terminal's screen,
// read back as runs of styled cells for the main session's pane (P12 phase 5).
import { release } from 'node:os';

/** The pseudo-terminal package (ADR-0032), as check-native.mjs names it too. */
export const PTY_PACKAGE = '@lydell/node-pty';

/** A program running in a pseudo-terminal: the part of the package's `IPty` the host uses. */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}

/** Starts `file` with `args` (never through a shell, ADR-0003) in a new pseudo-terminal. */
export type PtySpawn = (file: string, args: string[], options: PtySpawnOptions) => PtyProcess;

/** The headless emulator: the part of `@xterm/headless`'s `Terminal` the host uses. */
export interface Emulator {
  readonly cols: number;
  readonly rows: number;
  write(data: string, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
}

/** A new emulator of `cols` × `rows` keeping `scrollback` lines, with its serializer. */
export type NewEmulator = (options: { cols: number; rows: number; scrollback: number }) => {
  emulator: Emulator;
  /** The current screen and scrollback, as text that draws them again in another terminal. */
  serialize: () => string;
};

export interface TerminalKit {
  spawn: PtySpawn;
  emulator: NewEmulator;
  /** What was loaded, for doctor: e.g. `@lydell/node-pty 1.2.0-beta.18 (win32-x64)`. */
  describe: string;
}

/** The kit, or why the terminal host is off. */
export type KitLoad = { on: true; kit: TerminalKit } | { on: false; why: string };

/** A cell's colour: the terminal's default, one of its 256, or an RGB value (0xRRGGBB). */
export type CellColor =
  { mode: 'default' } | { mode: 'palette'; n: number } | { mode: 'rgb'; n: number };

/** How a run of cells is drawn. */
export interface CellStyle {
  fg: CellColor;
  bg: CellColor;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  invisible: boolean;
  strike: boolean;
}

/** Cells next to each other drawn alike: their text, and how many columns it takes. */
export interface CellRun {
  text: string;
  width: number;
  style: CellStyle;
}

/**
 * A console's own copy of a terminal's screen (P12 phase 5): the same headless emulator as the
 * host's, fed the screen and the output the console gets, read back as runs of styled cells.
 */
export interface ScreenCopy {
  readonly cols: number;
  readonly rows: number;
  write(data: string, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
  /**
   * Rows `from` to `from + count` of what's on screen, each cut to `cols` columns; a row above
   * the screen (`from` below 0, down to `-history()`) is one of the lines kept above it.
   */
  rowsOf(from: number, count: number, cols: number): CellRun[][];
  /** How many lines are kept above the screen (none on the program's other screen). */
  history(): number;
  /** The cursor on screen (0-based). */
  cursor(): { x: number; y: number };
  /** The modes the program set that change what a key, a paste, the mouse or a focus change sends. */
  modes(): ScreenModes;
}

/** The modes a program set on its terminal that change what's sent to it. */
export interface ScreenModes {
  applicationCursorKeys: boolean;
  bracketedPaste: boolean;
  /** Which mouse reports it asked for (`?9`, `?1000`, `?1002`, `?1003`), and in which encoding. */
  mouse: 'none' | 'x10' | 'vt200' | 'drag' | 'any';
  /** The extended encoding (`?1006`). */
  sgrMouse: boolean;
  /** Focus events (`?1004`). */
  focus: boolean;
}

/** A new screen copy of `cols` × `rows`, keeping `scrollback` lines above the screen (none by default). */
export type NewScreenCopy = (size: {
  cols: number;
  rows: number;
  scrollback?: number;
}) => ScreenCopy;

/** The screen copy, or why it can't load. */
export type ScreenKitLoad = { on: true; screen: NewScreenCopy } | { on: false; why: string };

interface HeadlessCell {
  getChars(): string;
  getWidth(): number;
  isFgDefault(): boolean;
  isFgPalette(): boolean;
  isFgRGB(): boolean;
  getFgColor(): number;
  isBgDefault(): boolean;
  isBgPalette(): boolean;
  isBgRGB(): boolean;
  getBgColor(): number;
  isBold(): number;
  isDim(): number;
  isItalic(): number;
  isUnderline(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
}

interface HeadlessScreen extends Emulator {
  buffer: {
    active: {
      baseY: number;
      cursorX: number;
      cursorY: number;
      getLine(
        y: number,
      ): { getCell(x: number, cell?: HeadlessCell): HeadlessCell | undefined } | undefined;
      getNullCell(): HeadlessCell;
    };
  };
  modes: {
    applicationCursorKeysMode: boolean;
    bracketedPasteMode: boolean;
    mouseTrackingMode: ScreenModes['mouse'];
    sendFocusMode: boolean;
  };
  parser: {
    registerCsiHandler(
      id: { prefix?: string; final: string },
      callback: (params: (number | number[])[]) => boolean,
    ): unknown;
    registerEscHandler(id: { final: string }, handler: () => boolean): unknown;
  };
}

const colorOf = (palette: boolean, rgb: boolean, n: number): CellColor =>
  palette ? { mode: 'palette', n } : rgb ? { mode: 'rgb', n } : { mode: 'default' };

const sameColor = (a: CellColor, b: CellColor): boolean =>
  a.mode === b.mode && (a.mode === 'default' || a.n === (b as { n: number }).n);

function styleOf(cell: HeadlessCell): CellStyle {
  return {
    fg: colorOf(cell.isFgPalette(), cell.isFgRGB(), cell.getFgColor()),
    bg: colorOf(cell.isBgPalette(), cell.isBgRGB(), cell.getBgColor()),
    bold: cell.isBold() !== 0,
    dim: cell.isDim() !== 0,
    italic: cell.isItalic() !== 0,
    underline: cell.isUnderline() !== 0,
    inverse: cell.isInverse() !== 0,
    invisible: cell.isInvisible() !== 0,
    strike: cell.isStrikethrough() !== 0,
  };
}

/** Whether two styles draw alike. */
export function sameStyle(a: CellStyle, b: CellStyle): boolean {
  return (
    sameColor(a.fg, b.fg) &&
    sameColor(a.bg, b.bg) &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse &&
    a.invisible === b.invisible &&
    a.strike === b.strike
  );
}

/** A screen copy over a headless emulator. */
function screenCopy(term: HeadlessScreen): ScreenCopy {
  // The emulator says which mouse reports the program asked for, not their encoding: `?1006` is
  // followed here (the handlers only look; the emulator still acts on it), and a reset clears it.
  let sgrMouse = false;
  const sgr = (on: boolean) => (params: (number | number[])[]) => {
    if (params.some((param) => param === 1006)) sgrMouse = on;
    return false;
  };
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, sgr(true));
  term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, sgr(false));
  term.parser.registerEscHandler({ final: 'c' }, () => {
    sgrMouse = false;
    return false;
  });
  return {
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    write: (data, callback) => term.write(data, callback),
    resize: (cols, rows) => term.resize(cols, rows),
    dispose: () => term.dispose(),
    rowsOf: (from, count, cols) => {
      const buffer = term.buffer.active;
      const cell = buffer.getNullCell();
      const out: CellRun[][] = [];
      for (let y = from; y < from + count; y++) {
        const line = buffer.getLine(buffer.baseY + y);
        const runs: CellRun[] = [];
        let used = 0;
        for (let x = 0; line && x < term.cols && used < cols; x++) {
          const got = line.getCell(x, cell);
          if (!got) break;
          const width = got.getWidth();
          // The second half of a wide character.
          if (width === 0) continue;
          if (used + width > cols) break;
          const style = styleOf(got);
          const text = got.getChars() || ' ';
          const last = runs.at(-1);
          if (last && sameStyle(last.style, style)) {
            last.text += text;
            last.width += width;
          } else {
            runs.push({ text, width, style });
          }
          used += width;
        }
        out.push(runs);
      }
      return out;
    },
    history: () => term.buffer.active.baseY,
    cursor: () => ({ x: term.buffer.active.cursorX, y: term.buffer.active.cursorY }),
    modes: () => ({
      applicationCursorKeys: term.modes.applicationCursorKeysMode,
      bracketedPaste: term.modes.bracketedPasteMode,
      mouse: term.modes.mouseTrackingMode,
      sgrMouse,
      focus: term.modes.sendFocusMode,
    }),
  };
}

/**
 * Loads the headless emulator alone, for a console's own copy of a terminal's screen: pure JS,
 * so a console draws a terminal even where the pseudo-terminal's binary can't load.
 */
export async function loadScreenKit(): Promise<ScreenKitLoad> {
  let headless: HeadlessModule;
  try {
    headless = exportsOf<HeadlessModule>(await import('@xterm/headless'));
  } catch (error) {
    return {
      on: false,
      why: `the terminal emulator can't load: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const build = Number(release().split('.')[2]);
  const windowsPty =
    process.platform === 'win32' && Number.isFinite(build)
      ? { windowsPty: { backend: 'conpty', buildNumber: build } }
      : {};
  return {
    on: true,
    screen: ({ cols, rows, scrollback = 0 }) =>
      screenCopy(
        new headless.Terminal({
          cols,
          rows,
          scrollback,
          allowProposedApi: true,
          ...windowsPty,
        }) as unknown as HeadlessScreen,
      ),
  };
}

/** How the kit is loaded; tests give one that fails. */
export type KitLoader = () => Promise<KitLoad>;

interface PtyModule {
  spawn: (file: string, args: string[], options: PtySpawnOptions) => PtyProcess;
}
interface HeadlessModule {
  Terminal: new (options: Record<string, unknown>) => Emulator & {
    loadAddon(addon: unknown): void;
  };
}
interface SerializeModule {
  SerializeAddon: new () => { serialize(): string };
}

/** A CommonJS package's exports through `import()`: named, or on `default`. */
function exportsOf<T>(loaded: unknown): T {
  const named = loaded as Record<string, unknown>;
  return (named.default && typeof named.default === 'object' ? named.default : named) as T;
}

/**
 * The pseudo-terminal package's version, from the package.json above its main file (the package
 * doesn't export its package.json); empty when it can't be read.
 */
async function ptyVersion(): Promise<string> {
  try {
    const [{ createRequire }, { readFileSync }, path] = await Promise.all([
      import('node:module'),
      import('node:fs'),
      import('node:path'),
    ]);
    const require = createRequire(import.meta.url);
    let dir = path.dirname(require.resolve(PTY_PACKAGE));
    for (let up = 0; up < 5; up++) {
      try {
        const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === PTY_PACKAGE) return pkg.version ?? '';
      } catch {
        // No package.json here: look one folder up.
      }
      dir = path.dirname(dir);
    }
  } catch {
    // The package doesn't resolve: the load itself says why.
  }
  return '';
}

/**
 * Loads the packages. Loading the pseudo-terminal loads its binary for this OS and CPU; a machine
 * with none (or a blocked file) gives `on: false` with the package's own reason.
 */
export const loadTerminalKit: KitLoader = async () => {
  let pty: PtyModule;
  let headless: HeadlessModule;
  let serialize: SerializeModule;
  try {
    pty = exportsOf<PtyModule>(await import('@lydell/node-pty'));
    if (typeof pty.spawn !== 'function') throw new Error(`${PTY_PACKAGE} has no spawn`);
  } catch (error) {
    const first = (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
    return {
      on: false,
      why: `the pseudo-terminal (${PTY_PACKAGE}) can't load on ${process.platform}-${process.arch}: ${first}`,
    };
  }
  try {
    headless = exportsOf<HeadlessModule>(await import('@xterm/headless'));
    serialize = exportsOf<SerializeModule>(await import('@xterm/addon-serialize'));
  } catch (error) {
    return {
      on: false,
      why: `the terminal emulator can't load: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  // Windows' pseudo-terminal redraws lines itself; the emulator is told, so it doesn't reflow them.
  const build = Number(release().split('.')[2]);
  const windowsPty =
    process.platform === 'win32' && Number.isFinite(build)
      ? { windowsPty: { backend: 'conpty', buildNumber: build } }
      : {};
  return {
    on: true,
    kit: {
      spawn: (file, args, options) => pty.spawn(file, args, options),
      emulator: ({ cols, rows, scrollback }) => {
        const emulator = new headless.Terminal({
          cols,
          rows,
          scrollback,
          allowProposedApi: true,
          ...windowsPty,
        });
        const addon = new serialize.SerializeAddon();
        emulator.loadAddon(addon);
        return { emulator, serialize: () => addon.serialize() };
      },
      describe: `${[PTY_PACKAGE, await ptyVersion()].filter(Boolean).join(' ')} (${process.platform}-${process.arch})`,
    },
  };
};
