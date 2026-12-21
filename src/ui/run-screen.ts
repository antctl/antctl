// Watching an agent's run in the UI (FR-11.02, FR-17.18; ADR-0032 points 1 and 2; P12 phase
// 11): under the native runtime each run's launcher runs in a terminal of the daemon's terminal
// host, which shows the run's actions as they come. The UI attaches to the selected run's
// terminal for watching only (the pipe never lets anything typed reach a run's terminal), keeps
// its own copy of the screen as the main session's pane does, and the `terminal` widget, or the
// view area at full size, draws it. One run's terminal is followed at a time: the one the view on
// screen shows; following another detaches from the first. When the run ends its terminal goes,
// and the widget says so. A run in a terminal manager's terminal (e.g. Herdr) is watched by reading
// its screen's text every `MANAGER_POLL_MS` into the UI's own copy, so it draws the same way.
import type { TerminalSize } from '../terminals/host.js';
import type { NewScreenCopy, ScreenCopy, ScreenKitLoad } from '../terminals/kit.js';
import { drawScreen, type DrawnScreen } from './screen.js';
import { readableStream } from './stream-text.js';
import type { PaneAttachment } from './attachment.js';

/** The run whose terminal to follow, and its terminal in the daemon's host or a terminal manager. */
export interface RunTarget {
  run: string;
  terminal: string;
  /** The terminal is a terminal manager's, read for its text, not the daemon host's. */
  manager?: boolean;
}

/** What following a run's terminal shows now. */
export type RunScreenView =
  | { kind: 'none' }
  | { kind: 'attaching'; run: string }
  | { kind: 'screen'; run: string }
  | { kind: 'ended'; run: string; text: string }
  | { kind: 'error'; run: string; text: string };

/** The state as the frame reads it: a new object after each change. */
export interface RunScreenState {
  view: RunScreenView;
  version: number;
}

export interface RunScreenDeps {
  /** The UI's copy of a screen, or why it can't load. */
  screens: ScreenKitLoad;
  /** Attaches to the daemon's terminal `terminal` (for watching: nothing is typed into it). */
  attach: (terminal: string, size: TerminalSize) => Promise<PaneAttachment>;
  /** A terminal manager's terminal's screen and recent lines as text; none, and it can't be read. */
  read?: (terminal: string, lines?: number) => Promise<string>;
  /** Lets go of what `read` holds, when the UI closes. */
  release?: () => Promise<void>;
}

/** How often a terminal manager's terminal is read again while it's followed. */
export const MANAGER_POLL_MS = 700;

/** How wide the copy a terminal manager's text is written into is. */
const MANAGER_COLS = 200;

/** How long changes are gathered before the frame draws again. */
const DRAW_MS = 16;

/** The size a watching UI asks with; a run's terminal keeps its own size anyway. */
const WATCH_SIZE: TerminalSize = { cols: 80, rows: 24 };

/** The selected run's terminal, followed for watching. */
export class RunScreen {
  private state: RunScreenState = { view: { kind: 'none' }, version: 0 };
  private readonly listeners = new Set<() => void>();
  private target: RunTarget | undefined;
  private attachment: PaneAttachment | undefined;
  private copy: ScreenCopy | undefined;
  private drawTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  /** The text last read from a terminal manager's terminal, so an unchanged read draws nothing. */
  private lastText: string | undefined;
  private closed = false;
  /** The pane's size, so a terminal manager's screen is read for as many lines as the pane shows. */
  private paneRows = 0;
  /** Counts the follows, so an attach that comes back late for an older one is let go. */
  private generation = 0;

  constructor(private readonly deps: RunScreenDeps) {}

  readonly get = (): RunScreenState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The run being followed, if any. */
  get following(): RunTarget | undefined {
    return this.target;
  }

  /**
   * Follows `target`'s terminal (attaching for watching), or none; the same target again changes
   * nothing, and another detaches from the one before.
   */
  follow(target: RunTarget | undefined): void {
    if (this.closed) return;
    if (target?.run === this.target?.run && target?.terminal === this.target?.terminal) return;
    const generation = ++this.generation;
    this.target = target;
    void this.let(this.attachment);
    this.attachment = undefined;
    this.stopPolling();
    this.copy?.dispose();
    this.copy = undefined;
    if (!target) return this.show({ kind: 'none' });
    if (target.manager) {
      if (!this.deps.read) {
        return this.show({
          kind: 'error',
          run: target.run,
          text: "the terminal manager's terminals can't be read from here",
        });
      }
      if (!this.deps.screens.on) {
        return this.show({
          kind: 'error',
          run: target.run,
          text: `the UI can't draw a terminal here: ${this.deps.screens.why}`,
        });
      }
      this.show({ kind: 'attaching', run: target.run });
      void this.poll(target, this.deps.read, this.deps.screens.screen, generation);
      return;
    }
    if (!this.deps.screens.on) {
      return this.show({
        kind: 'error',
        run: target.run,
        text: `the UI can't draw a terminal here: ${this.deps.screens.why}`,
      });
    }
    this.show({ kind: 'attaching', run: target.run });
    void this.attach(target, this.deps.screens.screen, generation);
  }

  /** Tells it how big the pane drawing it is. */
  setSize(_cols: number, rows: number): void {
    this.paneRows = Math.max(0, rows);
  }

  /** Its screen in `cols` × `rows`, ending with the last line the run printed. */
  screen(cols: number, rows: number): DrawnScreen {
    return drawScreen(this.copy, cols, rows, { trim: true });
  }

  /** Detaches and stops. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.drawTimer) clearTimeout(this.drawTimer);
    this.stopPolling();
    const attachment = this.attachment;
    this.attachment = undefined;
    this.copy?.dispose();
    this.copy = undefined;
    await this.let(attachment);
    await this.deps.release?.().catch(() => undefined);
  }

  private async let(attachment: PaneAttachment | undefined): Promise<void> {
    await attachment?.detach().catch(() => undefined);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    this.lastText = undefined;
  }

  /**
   * Reads a terminal manager's terminal now and again every `MANAGER_POLL_MS` while it's the one
   * followed: its text into a new copy when it changed. A read that fails once the screen was shown
   * means the terminal went (the run ended): the last screen stays under a line saying so.
   */
  private async poll(
    target: RunTarget,
    read: (terminal: string, lines?: number) => Promise<string>,
    newCopy: NewScreenCopy,
    generation: number,
  ): Promise<void> {
    let text: string;
    try {
      // At least a full pane of lines, so what's read fills it however tall it is.
      text = await read(target.terminal, Math.min(1000, Math.max(200, this.paneRows * 2)));
    } catch (error) {
      if (generation !== this.generation || this.closed) return;
      const why = error instanceof Error ? error.message : String(error);
      this.show(
        this.state.view.kind === 'screen'
          ? { kind: 'ended', run: target.run, text: `the run's terminal is gone (${why})` }
          : { kind: 'error', run: target.run, text: why },
      );
      return;
    }
    if (generation !== this.generation || this.closed) return;
    if (text !== this.lastText) {
      this.lastText = text;
      // An agent tool's JSON events show as what it said and did, not as raw JSON.
      const shown = readableStream(text) ?? text;
      const lines = shown.replace(/\s+$/, '').split(/\r?\n/);
      // The copy is at least as tall as the pane, so a short screen sits at the top as a terminal's
      // does, and a long one shows its last lines.
      const copy = newCopy({
        cols: MANAGER_COLS,
        rows: Math.max(1, lines.length, Math.min(this.paneRows, 300)),
      });
      copy.write(lines.join('\r\n'), () => {
        if (generation === this.generation) this.changed();
      });
      this.copy?.dispose();
      this.copy = copy;
      if (this.state.view.kind !== 'screen') this.show({ kind: 'screen', run: target.run });
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.poll(target, read, newCopy, generation);
    }, MANAGER_POLL_MS);
  }

  private async attach(
    target: RunTarget,
    newCopy: NewScreenCopy,
    generation: number,
  ): Promise<void> {
    let attachment: PaneAttachment;
    try {
      attachment = await this.deps.attach(target.terminal, WATCH_SIZE);
    } catch (error) {
      if (generation !== this.generation) return;
      this.show({
        kind: 'error',
        run: target.run,
        text: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (generation !== this.generation || this.closed) {
      await this.let(attachment);
      return;
    }
    const copy = newCopy({ cols: attachment.screen.cols, rows: attachment.screen.rows });
    this.copy = copy;
    this.attachment = attachment;
    copy.write(attachment.screen.data, () => this.changed());
    attachment.on('output', (data) => copy.write(data, () => this.changed()));
    attachment.on('resized', (size) => {
      copy.resize(size.cols, size.rows);
      this.changed();
    });
    attachment.on('end', (end) => {
      if (this.attachment !== attachment) return;
      this.attachment = undefined;
      // The last screen stays drawn under the line saying it ended.
      const text = end.exit
        ? 'it finished: this is its last screen'
        : 'the fleet stopped showing it; it shows again on the next refresh';
      this.show({ kind: 'ended', run: target.run, text });
    });
    this.show({ kind: 'screen', run: target.run });
  }

  private show(view: RunScreenView): void {
    if (this.closed) return;
    this.state = { view, version: this.state.version + 1 };
    for (const listener of this.listeners) listener();
  }

  /** The screen changed: the frame draws again soon, once for a burst of output. */
  private changed(): void {
    if (this.drawTimer || this.closed) return;
    this.drawTimer = setTimeout(() => {
      this.drawTimer = undefined;
      this.show(this.state.view);
    }, DRAW_MS);
  }
}
