// Asks your terminal for its background colour (OSC 11) as the UI opens, to draw with the colours
// that read on it. The answers are taken out of your input by the mouse's filter (`mouse.ts`), also
// those that come late, so none shows on screen or is read as typed keys.
import type { UiMouse } from './mouse.js';

/** The longest the UI waits for the answer before it opens dark. */
export const BACKGROUND_WAIT_MS = 100;

/** The question, then one every terminal answers: its answer says no other one is coming. */
const ASK = '\u001b]11;?\u0007\u001b[c';

/** True for a light background: `rgb:rrrr/gggg/bbbb`, each part of one to four hex digits. */
export function isLight(color: string): boolean | undefined {
  const parts = /^rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(color)?.slice(1);
  if (!parts) return undefined;
  const [r, g, b] = parts.map((one) => parseInt(one, 16) / (16 ** one.length - 1));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.5;
}

/** What your terminal is, `light` or `dark`; undefined when it didn't say in time. */
export async function askBackground(
  input: NodeJS.ReadStream,
  output: { write(text: string): unknown },
  mouse: UiMouse,
  waitMs = BACKGROUND_WAIT_MS,
): Promise<'light' | 'dark' | undefined> {
  let answer: 'light' | 'dark' | undefined;
  let done: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => (done = resolve));
  const stop = mouse.on((event) => {
    if (event.kind === 'background') {
      const light = isLight(event.color);
      if (light !== undefined) answer = light ? 'light' : 'dark';
    }
    if (event.kind === 'device') done();
  });
  // What was typed meanwhile is given back for the UI to read.
  let typed = '';
  const read = (): void => {
    for (let chunk = input.read(); chunk !== null; chunk = input.read()) typed += String(chunk);
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    input.setRawMode?.(true);
    input.on('readable', read);
    mouse.expectReplies();
    output.write(ASK);
    await Promise.race([
      answered,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs))),
    ]);
  } finally {
    clearTimeout(timer);
    mouse.stopAsking();
    input.removeListener('readable', read);
    // Raw mode stays for the UI, which reads next and ends it. Ending it here would leave a read of
    // whole lines waiting on Windows, which keeps the process after the UI closes.
    stop();
    if (typed !== '') input.unshift(Buffer.from(typed));
  }
  return answer;
}
