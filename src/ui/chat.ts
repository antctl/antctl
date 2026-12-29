// An agent's chat for the UI's right side, read from its run's full log as the log grows: what the
// agent said, whole, and between two messages the tools it used, counted as one. The log is the same
// for a running and an ended run, and has its secrets hidden already.
import { open, stat } from 'node:fs/promises';
import { SECRET_PATTERNS } from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';
import { plainText, resultText, toolCall } from '../runs/doing.js';
import { fit, takeCols, textWidth, wrapText } from './lines.js';
import type { Line, Tone } from './model.js';
import { tookText } from '../units.js';

/** One use of a tool: `ok` is undefined while it runs, null when the tool didn't say. */
export interface ToolUse {
  id: string;
  /** `$ npm test` for a command, else the tool and what it works on. */
  text: string;
  ok: boolean | null | undefined;
  /** What it gave back, on one line, cut short. */
  result: string;
}

export type ChatItem =
  | { kind: 'text'; text: string }
  | { kind: 'tools'; id: number; uses: ToolUse[] }
  | { kind: 'note'; text: string; tone: Tone; apart?: true };

/** A line's JSON: the four agent tools' forms differ. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const isObject = (value: Json): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** True for an event only one of the four agent tools with a form of its own here prints. */
function hasOwnForm(event: Json): boolean {
  const type = typeof event.type === 'string' ? event.type : '';
  return (
    (['init', 'step_update', 'result'].includes(event.event) && isObject(event[event.event])) ||
    /^(?:thread|turn|item)\./.test(type) ||
    ((isObject(event.part) || (type === 'error' && isObject(event.error))) &&
      event.sessionID !== undefined) ||
    ((type === 'system' || type === 'result') && typeof event.subtype === 'string') ||
    ((type === 'assistant' || type === 'user') && Array.isArray(event.message?.content)) ||
    type === 'rate_limit_event'
  );
}

/** The usual fields for what an agent says, tried in this order. */
const TEXT_FIELDS = ['text', 'content', 'message', 'result', 'response'];

/** What a JSON value of no known form says, or '' when none of the usual fields holds a text. */
function saidIn(value: Json, depth = 0): string {
  if (typeof value === 'string') return value;
  if (depth > 4 || typeof value !== 'object' || value === null) return '';
  if (Array.isArray(value)) {
    return value
      .map((one) => saidIn(one, depth + 1))
      .filter((one) => one.trim() !== '')
      .join('\n');
  }
  // What you said, e.g. the job itself printed back.
  if (value.role === 'user' || value.type === 'user') return '';
  for (const field of TEXT_FIELDS) {
    const said = saidIn(value[field], depth + 1);
    if (said.trim() !== '') return said;
  }
  return '';
}

/** What an event of no known form gives as an error, or '' when it is none. */
function errorIn(event: Json): string {
  const error = event.error;
  const said = typeof error === 'string' ? error : isObject(error) ? saidIn(error) : '';
  if (said.trim() !== '') return said;
  const failed = event.type === 'error' || event.event === 'error' || event.is_error === true;
  if (!failed) return '';
  return saidIn(event) || (isObject(error) ? plainText(error) : '') || 'error';
}

/** The most of a result that is kept: it shows as one line. */
const RESULT_CHARS = 300;

/** Without colour codes and other control characters, which would break the drawing. */
const clean = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]/g, '');

const oneLine = (text: string): string => {
  const line = clean(text)
    .slice(0, RESULT_CHARS * 4)
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > RESULT_CHARS ? `${line.slice(0, RESULT_CHARS)}…` : line;
};

/** A run's chat, filled by the lines of its log in order. */
export class Chat {
  readonly items: ChatItem[] = [];
  private groups = 0;
  /** The tool uses that haven't ended, by the id the agent tool gives them. */
  private readonly running = new Map<string, ToolUse>();
  /** The ids that ended, so an end printed twice counts once. */
  private readonly ended = new Set<string>();
  /** An Antigravity message, as its pieces arrive. */
  private pieces: { raw: string; item: Extract<ChatItem, { kind: 'text' }> } | undefined;

  /** One of the four tools with a form of its own printed this: what it leaves out stays out. */
  private ownForm = false;
  /** Says that the output can't be shown, until some of it can. */
  private unread: ChatItem | undefined;

  /** One line of the full log. */
  add(entry: { stream?: unknown; line?: unknown }): void {
    const line = typeof entry.line === 'string' ? entry.line : '';
    if (line.trim() === '') return;
    if (entry.stream === 'err') {
      // A warning isn't what stopped the agent.
      return this.note(line, /^\s*warning\b/i.test(line) ? 'muted' : 'bad');
    }
    let event: Json;
    if (line.trimStart().startsWith('{')) {
      try {
        event = JSON.parse(line);
      } catch {
        // Cut or changed on the way: shown as it is.
      }
    }
    if (event === undefined) return this.plain(line);
    this.ownForm ||= hasOwnForm(event);
    if (!this.ownForm) return this.other(event);
    if (event.event === 'step_update') return this.antigravity(event.step_update);
    if (event.event !== undefined) return this.antigravityRun(event);
    if (event.item !== undefined || /^(?:turn|thread)\./.test(event.type)) return this.codex(event);
    if (event.part !== undefined || (event.type === 'error' && event.error !== undefined)) {
      return this.opencode(event);
    }
    return this.claude(event);
  }

  /** A line that is no event. One that isn't kept may be a tool's end, so nothing is left open. */
  private plain(line: string): void {
    if (line === 'session text not kept') {
      for (const id of [...this.running.keys()]) this.finish(id, null, line);
      return;
    }
    const last = this.items.at(-1);
    if (last?.kind === 'text') last.text += `\n${clean(line)}`;
    else this.say(line);
  }

  /** JSON of another agent tool: its text, whatever else it holds. */
  private other(event: Json): void {
    const error = clean(errorIn(event)).trim();
    const text = clean(saidIn(event)).trim();
    // An error's own words show once, as the error.
    const failed = event.type === 'error' || event.event === 'error' || event.is_error === true;
    const said = failed || text === error ? '' : text;
    if (error !== '') {
      if (said !== '') this.say(said);
      this.readable();
      const last = this.items.at(-1);
      if (last?.kind !== 'note' || last.text !== `✗ ${error}`) this.note(`✗ ${error}`, 'bad');
      return;
    }
    if (said === '') {
      if (this.items.length > 0) return;
      this.unread = {
        kind: 'note',
        text: "its output is JSON with no text I know how to show; the run's log has all of it",
        tone: 'muted',
      };
      this.items.push(this.unread);
      return;
    }
    const last = this.items.at(-1);
    // A last event often says the whole answer once more.
    if (last?.kind !== 'text' || last.text !== said) this.say(said);
  }

  private say(text: string): void {
    if (text.trim() === '') return;
    this.readable();
    this.items.push({ kind: 'text', text: clean(text).trim() });
  }

  /** Some of the output can be shown after all. */
  private readable(): void {
    if (this.unread !== undefined) this.items.splice(this.items.indexOf(this.unread), 1);
    this.unread = undefined;
  }

  private note(text: string, tone: Tone): void {
    this.items.push({ kind: 'note', text: clean(text), tone });
  }

  /** A tool use started: it joins the ones since the last message. */
  private start(id: string, text: string): void {
    if (this.running.has(id) || this.ended.has(id)) return;
    const use: ToolUse = { id, text: clean(text), ok: undefined, result: '' };
    const last = this.items.at(-1);
    if (last?.kind === 'tools') last.uses.push(use);
    else this.items.push({ kind: 'tools', id: this.groups++, uses: [use] });
    this.running.set(id, use);
  }

  private finish(id: string, ok: boolean | null, result: string): void {
    const use = this.running.get(id);
    if (!use) return;
    this.running.delete(id);
    this.ended.add(id);
    use.ok = ok;
    use.result = oneLine(result);
  }

  /** A turn ended: what its tool never closed is over too, and ids may come again. */
  private turnEnded(text: string, tone: Tone): void {
    for (const id of [...this.running.keys()]) this.finish(id, null, '');
    this.ended.clear();
    this.pieces = undefined;
    this.note(text, tone);
  }

  private claude(event: Json): void {
    if (event.type === 'system' && event.subtype === 'init') {
      return this.note(`● started${event.model ? ` · ${event.model}` : ''}`, 'dim');
    }
    if (event.type === 'result') {
      const failed = event.is_error === true || event.subtype !== 'success';
      if (!failed) {
        const steps = typeof event.num_turns === 'number' ? ` · ${event.num_turns} steps` : '';
        return this.turnEnded(`✓ the turn ended${tookText(event.duration_ms)}${steps}`, 'ok');
      }
      const why = [
        event.subtype === 'success' ? '' : event.subtype,
        event.result,
        ...(Array.isArray(event.errors) ? event.errors : []),
      ]
        .map((one) => plainText(one))
        .filter((one) => one !== '')
        .join(': ');
      return this.turnEnded(`✗ the turn ended: ${why || 'error'}`, 'bad');
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Json[]) {
      if (block?.type === 'text' && event.type === 'assistant') {
        // What a helper inside the agent tool says goes to the agent, not to you.
        if (!event.parent_tool_use_id) this.say(String(block.text));
      } else if (block?.type === 'tool_use') {
        const input: Json = block.input ?? {};
        this.start(String(block.id), useText(String(block.name), input.command, input));
      } else if (block?.type === 'tool_result') {
        this.finish(
          String(block.tool_use_id),
          block.is_error !== true,
          resultText(block.content) || '(no output)',
        );
      }
    }
  }

  private codex(event: Json): void {
    if (event.type === 'thread.started') return this.note('● started', 'dim');
    if (event.type === 'turn.completed') return this.turnEnded('✓ the turn ended', 'ok');
    if (event.type === 'turn.failed') {
      return this.turnEnded(`✗ the turn ended: ${plainText(event.error) || 'error'}`, 'bad');
    }
    const item = event.item;
    if (!item) return;
    const done = event.type === 'item.completed';
    if (item.type === 'agent_message') return done ? this.say(String(item.text ?? '')) : undefined;
    if (item.type === 'error') return done ? this.note(plainText(item.message), 'bad') : undefined;
    // What it thinks and its own to-do list are no tool uses.
    if (item.type === 'reasoning' || item.type === 'todo_list') return;
    const id = String(item.id);
    const paths = Array.isArray(item.changes)
      ? item.changes.map((change: Json) => plainText(change?.path)).join(', ')
      : undefined;
    const name = item.type === 'mcp_tool_call' ? item.tool : item.type;
    this.start(
      id,
      useText(
        String(name),
        item.command,
        paths === undefined ? { Query: item.query } : { path: paths },
      ),
    );
    if (!done) return;
    const ok = item.type === 'command_execution' ? item.exit_code === 0 : item.status !== 'failed';
    this.finish(id, ok, plainText(item.aggregated_output ?? item.error) || '(no output)');
  }

  private antigravityRun(event: Json): void {
    if (event.event === 'init') {
      const model = event.init?.model;
      return this.note(`● started${model ? ` · ${model}` : ''}`, 'dim');
    }
    if (event.event !== 'result') return;
    const result: Json = event.result ?? {};
    if (result.status === 'SUCCESS') return this.turnEnded('✓ the turn ended', 'ok');
    const why = plainText(result.error) || plainText(result.status) || 'error';
    this.turnEnded(`✗ the turn ended: ${why}`, 'bad');
  }

  private antigravity(step: Json): void {
    if (step?.step_type === 'agent_response') {
      if (step.text_delta) {
        if (this.pieces === undefined) {
          if (String(step.text_delta).trim() === '') return;
          const item = { kind: 'text' as const, text: '' };
          this.items.push(item);
          this.pieces = { raw: '', item };
        }
        this.pieces.raw += String(step.text_delta);
        // Hidden again: a secret in a message that comes in pieces shows only once it is whole.
        this.pieces.item.text = redactText(clean(this.pieces.raw).trim(), SECRET_PATTERNS).value;
      }
      if (step.state === 'DONE') this.pieces = undefined;
      return;
    }
    if (step?.step_type !== 'tool') return;
    const id = String(step.step_index);
    const input: Json = step.tool_info?.parameters ?? {};
    this.start(id, useText(String(step.tool_name), input.CommandLine, input));
    if (step.state !== 'DONE' && step.state !== 'ERROR') return;
    const output = plainText(step.tool_info?.output ?? step.tool_info?.error ?? step.error);
    const code = /^Command exited with code (-?\d+)/.exec(output);
    const ok =
      step.state === 'DONE' && (input.CommandLine === undefined || !code || code[1] === '0');
    this.finish(id, ok, output || '(no output)');
  }

  private opencode(event: Json): void {
    if (event.type === 'error') {
      return this.turnEnded(`✗ the turn ended: ${plainText(event.error) || 'error'}`, 'bad');
    }
    const part = event.part;
    if (event.type === 'text') return this.say(String(part.text ?? ''));
    if (event.type !== 'tool_use') return;
    const state: Json = part.state ?? {};
    const input: Json = state.input ?? {};
    const id = String(part.callID ?? part.id);
    this.start(id, useText(String(part.tool), input.command, input));
    if (state.status !== 'completed' && state.status !== 'error') return;
    this.finish(
      id,
      state.status === 'completed',
      plainText(state.error || state.output) || '(no output)',
    );
  }
}

function useText(name: string, command: unknown, input: Json): string {
  const call = toolCall(name, typeof command === 'string' ? command : undefined, input);
  return call.kind === 'command' ? `$ ${call.text}` : call.text;
}

/** A run's chat that follows its log file: each `poll` reads only what was added. */
export class ChatLog {
  readonly chat = new Chat();
  /** Grows when the chat changed. */
  version = 0;
  private at = 0;
  private rest: Buffer = Buffer.alloc(0);
  private reading: Promise<boolean> | undefined;

  constructor(private readonly file: string) {}

  /** Reads what was added since the last time; true when there was something. */
  poll(): Promise<boolean> {
    return (this.reading ??= this.read().finally(() => (this.reading = undefined)));
  }

  private async read(): Promise<boolean> {
    // Not there yet: the run has printed nothing.
    const info = await stat(this.file).catch(() => undefined);
    if (!info || info.size <= this.at) return false;
    const handle = await open(this.file, 'r');
    let added: Buffer;
    try {
      const buffer = Buffer.alloc(info.size - this.at);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.at);
      added = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    this.at += added.length;
    // The last line may still be being written: it waits for its end.
    const all = Buffer.concat([this.rest, added]);
    const end = all.lastIndexOf(0x0a) + 1;
    this.rest = Buffer.from(all.subarray(end));
    if (end === 0) return false;
    for (const line of all.subarray(0, end).toString('utf8').split('\n')) {
      if (line === '') continue;
      try {
        this.chat.add(JSON.parse(line) as { stream?: unknown; line?: unknown });
      } catch {
        // A line that can't be read is left out; the rest still shows.
      }
    }
    this.version += 1;
    return true;
  }
}

/** What the UI reads a chat through: one run's, or all of a person's that is on. */
export interface ChatView {
  readonly chat: { readonly items: readonly ChatItem[] };
  readonly version: number;
  poll(): Promise<boolean>;
}

/** A part of a joined chat: a run's log, or something said between two runs. */
export type ChatPart = { log: ChatLog } | { note: string; tone: Tone };

/** Room for each part's own counts, so a click on one opens it alone. */
const GROUPS_A_PART = 100_000;

/** The whole conversation of a person that is on (P57): its runs' chats, with what came between. */
export class JoinedChat implements ChatView {
  chat: { items: ChatItem[] } = { items: [] };
  version = 0;

  constructor(private readonly parts: readonly ChatPart[]) {}

  async poll(): Promise<boolean> {
    const read = await Promise.all(
      this.parts.map((part) => ('log' in part ? part.log.poll() : Promise.resolve(false))),
    );
    if (this.version > 0 && !read.includes(true)) return false;
    this.chat = {
      items: this.parts.flatMap((part, at): ChatItem[] =>
        'log' in part
          ? part.log.chat.items.map((item) =>
              item.kind === 'tools' ? { ...item, id: at * GROUPS_A_PART + item.id } : item,
            )
          : [{ kind: 'note', text: part.note, tone: part.tone, apart: true }],
      ),
    };
    this.version += 1;
    return true;
  }
}

/** The chat as drawn: its lines, and the count each line belongs to, for clicks. */
export interface ChatLines {
  lines: Line[];
  groups: (number | undefined)[];
}

/** A text as it was written, wrapped: a wrapped line keeps the indent of its first. */
export function textLines(text: string, width: number, tone?: Tone): Line[] {
  return text.split(/\r?\n/).flatMap((raw): Line[] => {
    const indent = /^\s*/.exec(raw)![0];
    const body = raw.slice(indent.length);
    if (body === '') return [[{ t: ' ' }]];
    const flat = raw.replace(/\t/g, '  ');
    if (textWidth(flat) <= width) return [[tone ? { t: flat, tone } : { t: flat }]];
    // A tab takes more than one column, and a very deep indent leaves no room for the words.
    const lead = takeCols(indent.replace(/\t/g, '  '), Math.max(0, width - 10));
    // The text of a list item stays beside its mark, as wide as `wrapParts` draws the gap after it.
    const mark = /^(?:[-*•]|\d+[.)])\s+/.exec(body)?.[0] ?? '';
    const hang = ' '.repeat(Math.min(mark.replace(/\t/g, '  ').length, Math.max(0, width - 10)));
    return wrapText(body, Math.max(10, width - textWidth(lead)), {
      tone,
      indent: hang,
      first: lead === '' ? [] : [{ t: lead }],
    });
  });
}

/** Bold marked in a line of an agent's message, outside code: `**like this**` or `__like this__`. */
const BOLD = /(`[^`]*`)|(?<![\w*])(\*\*|__)(?=\S)(.+?)(?<=\S)\2(?![\w*])/g;

/** A line without its marks of bold, and which of its characters were inside them. */
function unmarked(line: string): { text: string; bold: boolean[] } {
  let text = '';
  const bold: boolean[] = [];
  const add = (part: string, on: boolean): void => {
    text += part;
    for (let i = 0; i < part.length; i++) bold.push(on);
  };
  let from = 0;
  for (const found of line.matchAll(BOLD)) {
    add(line.slice(from, found.index), false);
    if (found[1] !== undefined) add(found[1], false);
    else add(found[3]!, true);
    from = found.index + found[0].length;
  }
  add(line.slice(from), false);
  return { text, bold };
}

/** The lines of a wrapped text with its bold drawn as bold; `text` is what was wrapped. */
function emboldened(lines: Line[], text: string, bold: readonly boolean[]): Line[] {
  let at = 0;
  return lines.map((line) =>
    line.flatMap((seg): Line => {
      if (seg.deco === true) return [seg];
      const from = text.indexOf(seg.t, at);
      if (from < 0) return [seg];
      at = from + seg.t.length;
      const out: Line = [];
      for (let i = 0; i < seg.t.length;) {
        const on = bold[from + i] === true;
        let end = i + 1;
        while (end < seg.t.length && (bold[from + end] === true) === on) end++;
        const { join, ...rest } = seg;
        out.push({
          ...rest,
          t: seg.t.slice(i, end),
          ...(on ? { bold: true } : {}),
          ...(i === 0 && join !== undefined ? { join } : {}),
        });
        i = end;
      }
      return out;
    }),
  );
}

/** An agent's message: its headings and bold drawn as such, no word left out; code is left as is. */
export function messageLines(text: string, width: number): Line[] {
  let code = false;
  return text.split(/\r?\n/).flatMap((raw): Line[] => {
    if (/^\s*(```|~~~)/.test(raw)) {
      code = !code;
      return textLines(raw, width);
    }
    if (code) return textLines(raw, width);
    const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(raw);
    const made = unmarked((heading ? heading[1]! : raw).replace(/\t/g, '  '));
    const bold = heading ? made.bold.map(() => true) : made.bold;
    return emboldened(textLines(made.text, width), made.text, bold);
  });
}

/** The chat's lines: a blank line around each message, and each count open or closed. */
export function chatLines(
  items: readonly ChatItem[],
  isOpen: (group: number) => boolean,
  width: number,
): ChatLines {
  const lines: Line[] = [];
  const groups: (number | undefined)[] = [];
  const push = (more: Line[], group?: number): void => {
    for (const line of more) {
      lines.push(line);
      groups.push(group);
    }
  };
  let before: ChatItem['kind'] | undefined;
  for (const item of items) {
    const apart = item.kind === 'note' && item.apart === true;
    if (before !== undefined && (item.kind === 'text' || before === 'text' || apart)) {
      push([[{ t: ' ' }]]);
    }
    before = item.kind;
    if (item.kind === 'text') push(messageLines(item.text, width));
    else if (item.kind === 'note') push(textLines(item.text, width, item.tone));
    else {
      const opened = isOpen(item.id);
      const failed = item.uses.filter((use) => use.ok === false).length;
      const count = item.uses.length;
      push(
        [
          [
            { t: opened ? '▾ ' : '▸ ', tone: 'accent' },
            { t: `${count} tool use${count === 1 ? '' : 's'}`, tone: 'muted' },
            ...(failed > 0 ? [{ t: ` · ${failed} failed`, tone: 'bad' as const }] : []),
          ],
        ],
        item.id,
      );
      if (!opened) continue;
      for (const use of item.uses) {
        push([[{ t: fit(`  ${use.text.replace(/\t/g, '  ')}`, width), tone: 'text' }]]);
        const result =
          use.ok === undefined ? '    …' : `    ${use.ok === false ? '✗' : '←'} ${use.result}`;
        push([
          [
            {
              t: fit(result.trimEnd().replace(/\t/g, '  '), width),
              tone: use.ok === false ? 'bad' : 'dim',
            },
          ],
        ]);
      }
    }
  }
  return { lines, groups };
}
