// An agent tool's event stream made readable for the terminal pane (P38): a run started with JSON
// events out (e.g. Claude Code's stream-json) shows them as what the agent said, each tool it
// called with its key argument, a short line of each result, and how the turn ended. Lines a
// terminal wrapped are joined back before reading; anything that isn't an event stays as it is.

/** The colours: ANSI for a terminal copy, none for a plain log. */
const ANSI = {
  DIM: '\x1b[2m',
  CYAN: '\x1b[36m',
  GREEN: '\x1b[32m',
  RED: '\x1b[31m',
  OFF: '\x1b[0m',
};
const PLAIN = { DIM: '', CYAN: '', GREEN: '', RED: '', OFF: '' };
let { DIM, CYAN, GREEN, RED, OFF } = ANSI;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One line, at most `max` characters. */
function short(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** A tool call's key argument: the command, file, pattern or what it's for. */
function toolArgument(input: unknown): string {
  if (!isObject(input)) return '';
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description']) {
    const value = input[key];
    if (typeof value === 'string' && value !== '') return short(value);
  }
  const json = JSON.stringify(input);
  return json === '{}' ? '' : short(json);
}

/** A tool result's text, from a string or a list of text blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (isObject(block) && typeof block.text === 'string' ? block.text : ''))
      .join(' ');
  }
  return '';
}

function seconds(ms: unknown): string {
  return typeof ms === 'number' ? ` · ${Math.max(1, Math.round(ms / 1000))}s` : '';
}

/** The lines one event shows as; none for the ones that only matter to the harness. */
function eventLines(event: Json): string[] {
  const message = isObject(event.message) ? event.message : undefined;
  const blocks = Array.isArray(message?.content) ? (message.content as unknown[]) : [];
  switch (event.type) {
    case 'system':
      if (event.subtype !== 'init') return [];
      return [`${DIM}● started${typeof event.model === 'string' ? ` · ${event.model}` : ''}${OFF}`];
    case 'assistant':
      return blocks.flatMap((block) => {
        if (!isObject(block)) return [];
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
          return ['', ...block.text.trim().split(/\r?\n/)];
        }
        if (block.type === 'tool_use') {
          const name = typeof block.name === 'string' ? block.name : 'tool';
          const argument = toolArgument(block.input);
          return [`${CYAN}→ ${name}${OFF}${argument === '' ? '' : ` ${argument}`}`];
        }
        return [];
      });
    case 'user':
      return blocks.flatMap((block) => {
        if (!isObject(block) || block.type !== 'tool_result') return [];
        const text = short(resultText(block.content), 140);
        if (block.is_error === true) return [`${RED}  ✗ ${text || 'failed'}${OFF}`];
        return [`${DIM}  ← ${text || '(no output)'}${OFF}`];
      });
    case 'result': {
      const failed = event.is_error === true || event.subtype !== 'success';
      const turns = typeof event.num_turns === 'number' ? ` · ${event.num_turns} steps` : '';
      return [
        '',
        failed
          ? `${RED}✗ the turn ended: ${String(event.subtype ?? 'error')}${seconds(event.duration_ms)}${OFF}`
          : `${GREEN}✓ the turn ended${seconds(event.duration_ms)}${turns}${OFF}`,
      ];
    }
    default: {
      // Another tool's events: its message text when it has one, else nothing.
      const item = isObject(event.item) ? event.item : event;
      const text = typeof item.text === 'string' ? item.text : undefined;
      return text === undefined || text.trim() === '' ? [] : ['', ...text.trim().split(/\r?\n/)];
    }
  }
}

/** How many lines a wrapped event may have been cut into. */
const MAX_JOIN = 400;

/**
 * The stream as readable lines, or undefined when `text` isn't an event stream (most of its lines
 * aren't JSON objects), so the screen shows as it is.
 */
export function readableStream(
  text: string,
  options: { color?: boolean } = {},
): string | undefined {
  ({ DIM, CYAN, GREEN, RED, OFF } = options.color === false ? PLAIN : ANSI);
  const lines = text.split(/\r?\n/);
  const filled = lines.filter((line) => line.trim() !== '');
  const starts = filled.filter((line) => line.trimStart().startsWith('{')).length;
  if (starts === 0 || starts * 2 < filled.length) return undefined;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trimStart().startsWith('{')) {
      if (line.trim() !== '') out.push(line);
      continue;
    }
    let joined = line.trim();
    let end = i;
    let event: unknown;
    for (;;) {
      try {
        event = JSON.parse(joined);
        break;
      } catch {
        if (end + 1 >= lines.length || end - i >= MAX_JOIN) break;
        end += 1;
        joined += lines[end]!.trim();
      }
    }
    if (isObject(event)) {
      out.push(...eventLines(event));
      i = end;
    } else if (lines.length - 1 === i || end + 1 >= lines.length) {
      // The last event may still be arriving: it shows once it's whole.
      break;
    } else {
      out.push(line);
    }
  }
  while (out[0] === '') out.shift();
  return out.join('\n');
}
