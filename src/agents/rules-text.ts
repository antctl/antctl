// A person's rules as items (FR-14.23, P39): a rule is one top-level `- ` (or `* `) item of its
// `rules.md`, with the indented lines under it. `rule add` appends one, `rule rm` takes one out,
// and everything else in the file stays as it is.
const ITEM = /^[-*] /;

/** Where each rule is: its first line and the line after its last, 0-based. */
function ranges(lines: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!ITEM.test(lines[i]!)) continue;
    let end = i + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end]!)) end++;
    out.push([i, end]);
    i = end - 1;
  }
  return out;
}

function linesOf(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Each rule as one line of text, in order. */
export function ruleItems(text: string): string[] {
  const lines = linesOf(text);
  return ranges(lines).map(([start, end]) =>
    lines
      .slice(start, end)
      .map((line, at) => (at === 0 ? line.replace(ITEM, '') : line.trim()))
      .join(' '),
  );
}

/** What the file says outside its `- ` rules, a paragraph a line: agents read it too. No headings. */
export function plainRules(text: string): string[] {
  const lines = linesOf(text.replace(/<!--[\s\S]*?-->/g, ''));
  for (const [start, end] of ranges(lines)) lines.fill('', start, end);
  return lines
    .map((line) => (/^#{1,6}\s/.test(line) ? '' : line.trim()))
    .join('\n')
    .split(/\n{2,}/)
    .map((part) => part.trim().replace(/\n/g, ' '))
    .filter((part) => part !== '');
}

/** The text with one more rule at the end of the rules, or in a new `# Rules` file. */
export function addRule(text: string, rule: string): string {
  const [first = '', ...rest] = rule
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
    .map((line) => line.trimEnd());
  const item = [`- ${first.replace(ITEM, '')}`, ...rest.map((line) => `  ${line.trim()}`)];
  const lines = linesOf(text);
  if (lines.every((line) => line.trim() === '')) return `# Rules\n\n${item.join('\n')}\n`;
  const all = ranges(lines);
  const at = all.length > 0 ? all[all.length - 1]![1] : lines.length;
  const before = lines.slice(0, at);
  const gap = all.length === 0 && before[before.length - 1]?.trim() !== '' ? [''] : [];
  return `${[...before, ...gap, ...item, ...lines.slice(at)].join('\n')}\n`;
}

/** The text without its `n`th rule (1-based); undefined when there's no such rule. */
export function removeRule(text: string, n: number): string | undefined {
  const lines = linesOf(text);
  const range = ranges(lines)[n - 1];
  if (range === undefined) return undefined;
  return `${[...lines.slice(0, range[0]), ...lines.slice(range[1])].join('\n')}\n`;
}
