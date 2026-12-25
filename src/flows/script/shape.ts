// The shape of an answer a flow script asks for (P74): `'text'`, `'number'`, `'yes/no'`, a choice
// `'a|b'`, a list `[shape]`, an object, or `{ '*': shape }` for any names. A key ending in `?` may be
// left out. Said in the brief, read from the reply's JSON and checked the same way for every vendor.
// Pure.

export type Shape = string | Shape[] | { [key: string]: Shape };

const WORDS = new Set(['text', 'number', 'yes/no']);

/** What is wrong with a shape a script gives; undefined when it is one. */
export function shapeProblem(shape: unknown, at = 'gives'): string | undefined {
  if (typeof shape === 'string') {
    if (WORDS.has(shape)) return undefined;
    const choices = shape.split('|').map((one) => one.trim());
    if (choices.length > 1 && choices.every((one) => one !== '')) return undefined;
    return `${at} is "${shape}"; a shape is 'text', 'number', 'yes/no', a choice like 'a|b', a list or an object`;
  }
  if (Array.isArray(shape)) {
    if (shape.length !== 1) return `${at} is a list, which names one shape for its items: ['text']`;
    return shapeProblem(shape[0], `${at}[]`);
  }
  if (typeof shape === 'object' && shape !== null) {
    const keys = Object.entries(shape);
    if (keys.length === 0) return `${at} is an empty object`;
    for (const [key, one] of keys) {
      const problem = shapeProblem(one, `${at}.${key}`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return `${at} isn't a shape`;
}

/** The shape as an agent reads it: JSON with what goes where. */
export function shapeText(shape: Shape): string {
  if (typeof shape === 'string') {
    if (shape === 'number') return '<number>';
    if (shape === 'yes/no') return '<true or false>';
    return shape === 'text' ? '"<text>"' : `"<${shape.split('|').join(' or ')}>"`;
  }
  if (Array.isArray(shape)) return `[${shapeText(shape[0]!)}, ...]`;
  return `{${Object.entries(shape)
    .map(([key, one]) =>
      key === '*'
        ? `"<name>": ${shapeText(one)}, ...`
        : key.endsWith('?')
          ? `"${key.slice(0, -1)}": ${shapeText(one)} or left out`
          : `"${key}": ${shapeText(one)}`,
    )
    .join(', ')}}`;
}

type Checked = { value: unknown } | { problem: string };

/** `value` as the shape wants it, or what is wrong with it. Form is forgiven where the meaning is plain. */
export function fitShape(value: unknown, shape: Shape, at = 'the answer'): Checked {
  if (typeof shape === 'string') {
    if (shape === 'number') {
      const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      return typeof number === 'number' && Number.isFinite(number)
        ? { value: number }
        : { problem: `${at} isn't a number` };
    }
    if (shape === 'yes/no') {
      if (typeof value === 'boolean') return { value };
      const word = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (word === 'yes' || word === 'true') return { value: true };
      if (word === 'no' || word === 'false') return { value: false };
      return { problem: `${at} isn't true or false` };
    }
    if (shape === 'text') {
      if (typeof value === 'string') return { value };
      if (typeof value === 'number' || typeof value === 'boolean') return { value: String(value) };
      return { problem: `${at} isn't a text` };
    }
    const choices = shape.split('|').map((one) => one.trim());
    const said = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const found = choices.find((one) => one.toLowerCase() === said);
    return found === undefined
      ? { problem: `${at} isn't one of ${choices.join(', ')}` }
      : { value: found };
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) return { problem: `${at} isn't a list` };
    const out: unknown[] = [];
    for (const [index, one] of value.entries()) {
      const read = fitShape(one, shape[0]!, `${at}[${index}]`);
      if ('problem' in read) return read;
      out.push(read.value);
    }
    return { value: out };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { problem: `${at} isn't an object` };
  }
  const given = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const named = Object.keys(shape).filter((key) => key !== '*');
  for (const key of named) {
    const name = key.endsWith('?') ? key.slice(0, -1) : key;
    if (given[name] === undefined || given[name] === null) {
      if (key.endsWith('?')) continue;
      return { problem: `${at}.${name} is missing` };
    }
    const read = fitShape(given[name], shape[key]!, `${at}.${name}`);
    if ('problem' in read) return read;
    out[name] = read.value;
  }
  const any = shape['*'];
  if (any !== undefined) {
    const known = new Set(named.map((key) => (key.endsWith('?') ? key.slice(0, -1) : key)));
    for (const [name, one] of Object.entries(given)) {
      if (known.has(name)) continue;
      const read = fitShape(one, any, `${at}.${name}`);
      if ('problem' in read) return read;
      out[name] = read.value;
    }
  }
  return { value: out };
}

/** The JSON values a reply holds, the likeliest first: its last fenced block, the whole, the last `{…}` or `[…]`. */
function* jsonIn(text: string): Generator<unknown> {
  const fences = [...text.matchAll(/```(?:json[c5]?)?[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```/gi)];
  for (const fence of fences.reverse()) {
    try {
      yield JSON.parse(fence[1]!);
    } catch {
      // Not JSON: the next place is tried.
    }
  }
  try {
    yield JSON.parse(text);
  } catch {
    // Words around it.
  }
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    const end = text.lastIndexOf(close);
    for (let start = text.indexOf(open); start >= 0 && start < end; ) {
      try {
        yield JSON.parse(text.slice(start, end + 1));
        break;
      } catch {
        start = text.indexOf(open, start + 1);
      }
    }
  }
}

/** The answer of the shape in a reply's text, or what is wrong with it for the one follow-up. */
export function readShape(text: string, shape: Shape): Checked {
  if (shape === 'text') return { value: text.trim() };
  let problem: string | undefined;
  for (const value of jsonIn(text)) {
    const read = fitShape(value, shape);
    if ('value' in read) return read;
    problem ??= read.problem;
  }
  // One word is enough for a number, a yes or no, or a choice.
  if (problem === undefined && typeof shape === 'string') {
    const read = fitShape(text.trim().replace(/^["'`*]+|["'`*.]+$/g, ''), shape);
    if ('value' in read) return read;
    return read;
  }
  return { problem: problem ?? 'the reply holds no JSON I can read' };
}
