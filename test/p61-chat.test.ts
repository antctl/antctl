// P61: the right side of the UI reads like a chat. The four agent tools' logs become messages in
// full with the tool uses between them counted as one, and a log that grows is read piece by piece.
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Chat, ChatLog, chatLines, textLines, type ChatItem } from '../src/ui/chat.js';
import type { Line } from '../src/ui/model.js';
import { tempDir } from './helpers.js';

const line = (event: unknown): { stream: string; line: string } => ({
  stream: 'out',
  line: typeof event === 'string' ? event : JSON.stringify(event),
});
const chatOf = (...events: unknown[]): ChatItem[] => {
  const chat = new Chat();
  for (const event of events) chat.add(line(event));
  return chat.items;
};
const plain = (lines: Line[]): string[] =>
  lines.map((one) =>
    one
      .map((seg) => seg.t)
      .join('')
      .trimEnd(),
  );
const said = (content: unknown[]): unknown => ({ type: 'assistant', message: { content } });
const gave = (id: string, content: string, is_error = false): unknown => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
});
const use = (id: string, command: string): unknown => ({
  type: 'tool_use',
  id,
  name: 'Bash',
  input: { command },
});

describe('a log as a chat (P61)', () => {
  it('counts the tool uses between two messages as one, with how each ended', () => {
    const items = chatOf(
      { type: 'system', subtype: 'init', model: 'haiku' },
      said([{ type: 'text', text: 'First I look.' }, use('1', 'ls')]),
      gave('1', 'a.txt'),
      said([use('2', 'npm test')]),
      gave('2', 'boom', true),
      said([{ type: 'text', text: 'It fails.' }]),
      { type: 'result', subtype: 'success', duration_ms: 4_000, num_turns: 3 },
    );
    expect(items.map((one) => one.kind)).toEqual(['note', 'text', 'tools', 'text', 'note']);
    const tools = items[2] as Extract<ChatItem, { kind: 'tools' }>;
    expect(tools.uses.map((one) => [one.text, one.ok, one.result])).toEqual([
      ['$ ls', true, 'a.txt'],
      ['$ npm test', false, 'boom'],
    ]);
    expect(items[4]).toMatchObject({ text: '✓ the turn ended · 4s · 3 steps', tone: 'ok' });
  });

  it("leaves out what a helper inside the agent tool says, and closes a turn's open tools", () => {
    const items = chatOf(
      { ...(said([{ type: 'text', text: 'inner' }]) as object), parent_tool_use_id: 'x' },
      said([use('1', 'sleep 99')]),
      { type: 'result', subtype: 'error_max_turns', is_error: true, result: 'too long' },
    );
    expect(items.some((one) => one.kind === 'text')).toBe(false);
    expect((items[0] as Extract<ChatItem, { kind: 'tools' }>).uses[0]!.ok).toBeNull();
    expect(items[1]).toMatchObject({ tone: 'bad' });
  });

  it("reads Codex's, OpenCode's and Antigravity's events too", () => {
    const codex = chatOf(
      { type: 'thread.started' },
      {
        type: 'item.completed',
        item: { id: 'a', type: 'command_execution', command: 'ls', exit_code: 1 },
      },
      { type: 'item.completed', item: { id: 'b', type: 'agent_message', text: 'done' } },
    );
    expect(codex.map((one) => one.kind)).toEqual(['note', 'tools', 'text']);
    expect((codex[1] as Extract<ChatItem, { kind: 'tools' }>).uses[0]).toMatchObject({
      text: '$ ls',
      ok: false,
    });

    const opencode = chatOf(
      {
        type: 'tool_use',
        sessionID: 'ses_1',
        part: {
          callID: 'c',
          tool: 'bash',
          state: { status: 'completed', input: { command: 'pwd' }, output: '/x' },
        },
      },
      { type: 'text', sessionID: 'ses_1', part: { text: 'here' } },
    );
    expect((opencode[0] as Extract<ChatItem, { kind: 'tools' }>).uses[0]).toMatchObject({
      text: '$ pwd',
      ok: true,
      result: '/x',
    });
    expect(opencode[1]).toEqual({ kind: 'text', text: 'here' });

    const step = (text_delta: string, state = 'RUNNING'): unknown => ({
      event: 'step_update',
      step_update: { step_type: 'agent_response', text_delta, state },
    });
    expect(chatOf(step('Hel'), step('lo'), step('', 'DONE'), step('Next'))).toEqual([
      { kind: 'text', text: 'Hello' },
      { kind: 'text', text: 'Next' },
    ]);
  });

  it('keeps colour codes out', () => {
    expect(chatOf('\u001b[31mred\u001b[0m')).toEqual([{ kind: 'text', text: 'red' }]);
  });
});

describe('the chat drawn (P61)', () => {
  it('shows a message whole and wraps a list item beside its mark', () => {
    expect(plain(textLines('- one two three four', 12))).toEqual(['- one two', '  three four']);
    expect(plain(textLines('a\n\n  b', 20))).toEqual(['a', '', '  b']);
  });

  it('shows a count closed, and each use once opened', () => {
    const items = chatOf(
      said([{ type: 'text', text: 'Look.' }, use('1', 'ls'), use('2', 'pwd')]),
      gave('1', 'x'),
      gave('2', 'y'),
    );
    const closed = chatLines(items, () => false, 60);
    expect(plain(closed.lines).join('\n')).not.toContain('$ ls');
    expect(plain(closed.lines).join('\n')).toMatch(/▸ .*2/);
    expect(closed.groups.filter((one) => one === 0)).toHaveLength(1);
    const open = plain(chatLines(items, () => true, 60).lines).join('\n');
    expect(open).toContain('$ ls');
    expect(open).toContain('$ pwd');
  });
});

describe('a log that grows (P61)', () => {
  it('reads only what was added, and waits for the end of a line', async () => {
    const file = path.join(tempDir(), 'full.jsonl');
    const log = new ChatLog(file);
    expect(await log.poll()).toBe(false);
    const first = `${JSON.stringify(line('one'))}\n`;
    writeFileSync(file, first + '{"stream":"out","li');
    expect(await log.poll()).toBe(true);
    expect(log.chat.items).toEqual([{ kind: 'text', text: 'one' }]);
    appendFileSync(file, 'ne":"two"}\nnot json\n');
    expect(await log.poll()).toBe(true);
    expect(log.chat.items).toEqual([{ kind: 'text', text: 'one\ntwo' }]);
    expect(await log.poll()).toBe(false);
  });
});
