// P57 phase 4: the UI. A person that is on is one row, waiting, sleeping or working, never waiting for
// you, its tokens counted once; and its right side joins the chats of all its turns.
// Covers FR-17.57.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTree } from '../src/tree/build.js';
import { ChatLog, JoinedChat, chatLines } from '../src/ui/chat.js';
import { headerFacts, stopScope } from '../src/ui/model.js';
import { treeText } from '../src/ui/tree-text.js';
import { fleet, ok, withCore } from './goal-helpers.js';

describe('a person that is on in the tree (P57)', () => {
  it('waits, sleeps and is gone when off, and never needs you', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['on', 'ana', '--check-every', '15m']);
    const read = () => withCore(home, (ledger) => buildTree(ledger, { home, folder: home }));
    const tree = await read();
    const row = tree.nodes.find((one) => one.kind === 'kept')!;
    expect(row).toMatchObject({ agent: 'ana', state: 'on', waitsForYou: false, running: false });
    expect(stopScope(tree, row.id)).toBeUndefined();
    expect(headerFacts(tree)).toMatchObject({ working: 0, waiting: 0, queued: 0 });
    const text = treeText(tree, String).join('\n');
    expect(text).toContain('on, nothing to do (1)');
    expect(text).toMatch(/on since .* · 0 turns · next look/);
    await ok(home, ['sleep', 'ana']);
    expect((await read()).nodes.find((one) => one.kind === 'kept')?.state).toBe('sleeping');
    await ok(home, ['off', 'ana']);
    expect((await read()).nodes.some((one) => one.kind === 'kept')).toBe(false);
  });

  it('joins the chats of its turns, each count opened alone', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kept-chat-'));
    const log = (name: string, text: string): ChatLog => {
      const use = { type: 'tool_use', id: name, name: 'Bash', input: { command: `echo ${name}` } };
      const lines = [{ type: 'text', text }, use].map((part) =>
        JSON.stringify({
          stream: 'out',
          line: JSON.stringify({ type: 'assistant', message: { content: [part] } }),
        }),
      );
      writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`);
      return new ChatLog(path.join(dir, name));
    };
    const chat = new JoinedChat([
      { note: 'you: hello', tone: 'accent' },
      { log: log('one', 'first') },
      { log: log('two', 'second') },
    ]);
    expect(await chat.poll()).toBe(true);
    expect(await chat.poll()).toBe(false);
    const groups = chat.chat.items.flatMap((item) => (item.kind === 'tools' ? [item.id] : []));
    expect(new Set(groups).size).toBe(2);
    const shown = chatLines(chat.chat.items, (id) => id === groups[1], 80).lines;
    const text = shown.map((line) => line.map((seg) => seg.t).join('')).join('\n');
    expect(text).toMatch(/you: hello[\s\S]*first[\s\S]*second[\s\S]*echo two/);
    expect(text).not.toContain('echo one');
  });
});
