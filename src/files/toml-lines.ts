// A small line scanner for TOML text: which line each key is on, and where each table's lines end.
// The parser gives values but no positions, so this is what turns a schema error's key path into a
// line (ADR-0005) and finds the lines to change in a comment-preserving edit. It never throws: on
// text it can't follow it just knows fewer keys.

export type KeyPath = readonly (string | number)[];

export interface KeyEntry {
  path: string[];
  /** `value`: a `key = value` line; `table`: a [header]; `implicit`: a table made by a dotted key or header. */
  kind: 'value' | 'table' | 'implicit';
  /** First and last line (1-based); a value can run over several lines. */
  line: number;
  endLine: number;
  /** For values: the leading whitespace and the key as written. */
  indent: string;
  keyText: string;
  /** For values: where a trailing comment starts on the last line, or -1. */
  commentStart: number;
}

export interface TableLines {
  /** The [header] line; 0 for the root table. */
  headerLine: number;
  /** The last line holding one of the table's own keys (the header line if none). */
  lastLine: number;
}

export interface TomlLines {
  entries: Map<string, KeyEntry>;
  /** Tables with a header, plus the root table under ''. */
  tables: Map<string, TableLines>;
  firstHeaderLine: number | undefined;
  /** The line of a key, or of its nearest ancestor that has one. */
  lineOf(path: KeyPath): number | undefined;
  /** The key (dotted) whose lines include `line`. */
  keyAtLine(line: number): string | undefined;
}

export function pathKey(path: KeyPath): string {
  return path.map(String).join('\u0000');
}

interface ScanState {
  /** Open brackets of a value running over several lines. */
  depth: number;
  /** The delimiter of an open multi-line string. */
  multi: '"""' | "'''" | null;
}

function skipSpaces(line: string, i: number): number {
  while (line[i] === ' ' || line[i] === '\t') i++;
  return i;
}

/** Index of the closing quote, skipping backslash escapes in basic strings; -1 if none. */
function closingQuote(line: string, from: number, quote: string): number {
  for (let i = from; i < line.length; i++) {
    if (quote === '"' && line[i] === '\\') i++;
    else if (line.startsWith(quote, i)) return i;
  }
  return -1;
}

function unescapeBasic(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

/** Parses a (possibly dotted, possibly quoted) key starting at `pos`. */
function parseKey(line: string, pos: number): { parts: string[]; end: number } | undefined {
  const parts: string[] = [];
  let i = pos;
  for (;;) {
    i = skipSpaces(line, i);
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      const close = closingQuote(line, i + 1, ch);
      if (close < 0) return undefined;
      const raw = line.slice(i + 1, close);
      parts.push(ch === '"' ? unescapeBasic(raw) : raw);
      i = close + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(line.slice(i));
      if (!bare) return undefined;
      parts.push(bare[0]);
      i += bare[0].length;
    }
    const next = skipSpaces(line, i);
    if (line[next] !== '.') return { parts, end: i };
    i = next + 1;
  }
}

/** Scans a value from `pos`, tracking strings and brackets; returns where a comment starts, or -1. */
function scanValue(line: string, pos: number, state: ScanState): number {
  let i = pos;
  while (i < line.length) {
    if (state.multi) {
      const close = closingQuote(line, i, state.multi);
      if (close < 0) return -1;
      i = close + 3;
      // Up to two quotes right before the closing delimiter belong to the string.
      while (line[i] === state.multi[0]) i++;
      state.multi = null;
      continue;
    }
    const ch = line[i];
    if (ch === '#') return i;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multi = line.startsWith('"""', i) ? '"""' : "'''";
      i += 3;
    } else if (ch === '"' || ch === "'") {
      const close = closingQuote(line, i + 1, ch);
      i = close < 0 ? line.length : close + 1;
    } else {
      if (ch === '[' || ch === '{') state.depth++;
      else if (ch === ']' || ch === '}') state.depth = Math.max(0, state.depth - 1);
      i++;
    }
  }
  return -1;
}

export function scanTomlLines(text: string): TomlLines {
  const entries = new Map<string, KeyEntry>();
  const tables = new Map<string, TableLines>([['', { headerLine: 0, lastLine: 0 }]]);
  // How many elements each array of tables has so far, by resolved path.
  const arrayCounts = new Map<string, number>();
  const state: ScanState = { depth: 0, multi: null };
  let table: string[] = [];
  let open: KeyEntry | undefined;
  let firstHeaderLine: number | undefined;
  // Every header and value line in order, duplicates included (for keyAtLine).
  const spans: KeyEntry[] = [];

  const addImplicit = (path: string[], line: number): void => {
    if (!entries.has(pathKey(path))) {
      entries.set(pathKey(path), {
        path,
        kind: 'implicit',
        line,
        endLine: line,
        indent: '',
        keyText: '',
        commentStart: -1,
      });
    }
  };
  const touchTable = (line: number): void => {
    const info = tables.get(pathKey(table));
    if (info) info.lastLine = line;
  };

  /** Resolves a header's key to a path, adding the current index of each array of tables. */
  const resolveHeader = (parts: string[], isArray: boolean, line: number): string[] => {
    const resolved: string[] = [];
    parts.forEach((part, index) => {
      resolved.push(part);
      const key = pathKey(resolved);
      if (index === parts.length - 1 && isArray) {
        const count = arrayCounts.get(key) ?? 0;
        arrayCounts.set(key, count + 1);
        addImplicit([...resolved], line);
        resolved.push(String(count));
      } else if (arrayCounts.has(key)) {
        resolved.push(String((arrayCounts.get(key) ?? 1) - 1));
      } else if (index < parts.length - 1) {
        addImplicit([...resolved], line);
      }
    });
    return resolved;
  };

  text.split('\n').forEach((line, index) => {
    const n = index + 1;
    if (open) {
      open.commentStart = scanValue(line, 0, state);
      open.endLine = n;
      touchTable(n);
      if (state.depth === 0 && !state.multi) open = undefined;
      return;
    }
    const start = line.search(/\S/);
    if (start < 0 || line[start] === '#') return;

    if (line[start] === '[') {
      const isArray = line[start + 1] === '[';
      const key = parseKey(line, start + (isArray ? 2 : 1));
      if (!key) return;
      table = resolveHeader(key.parts, isArray, n);
      entries.set(pathKey(table), {
        path: table,
        kind: 'table',
        line: n,
        endLine: n,
        indent: '',
        keyText: '',
        commentStart: -1,
      });
      tables.set(pathKey(table), { headerLine: n, lastLine: n });
      spans.push(entries.get(pathKey(table)) as KeyEntry);
      firstHeaderLine ??= n;
      return;
    }

    const key = parseKey(line, start);
    if (!key) return;
    const eq = skipSpaces(line, key.end);
    if (line[eq] !== '=') return;
    const path = [...table, ...key.parts];
    for (let len = table.length + 1; len < path.length; len++) addImplicit(path.slice(0, len), n);
    state.depth = 0;
    state.multi = null;
    const entry: KeyEntry = {
      path,
      kind: 'value',
      line: n,
      endLine: n,
      indent: line.slice(0, start),
      keyText: line.slice(start, key.end),
      commentStart: scanValue(line, eq + 1, state),
    };
    if (!entries.has(pathKey(path))) entries.set(pathKey(path), entry);
    spans.push(entry);
    touchTable(n);
    if (state.depth > 0 || state.multi) open = entry;
  });

  return {
    entries,
    tables,
    firstHeaderLine,
    lineOf(path) {
      for (let len = path.length; len > 0; len--) {
        const entry = entries.get(pathKey(path.slice(0, len)));
        if (entry) return entry.line;
      }
      return undefined;
    },
    keyAtLine(line) {
      for (const entry of spans) {
        if (entry.line <= line && line <= entry.endLine) {
          return entry.path.join('.');
        }
      }
      return undefined;
    },
  };
}
