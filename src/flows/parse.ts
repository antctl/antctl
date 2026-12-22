// Reads a flow file (core-design section 3): the values from the TOML parser, the lines from a light
// scan of the source, so a finding can say "line 42, step `route`, key `next`".
import { parse, TomlError } from 'smol-toml';
import type { Finding } from './schema.js';

/** Where a flow's keys and steps are in a file: 1-based lines, or none when unknown. */
export interface LineSource {
  /** A step's header (no key) or one of its keys; 'flow' is the flow's own keys. */
  lineOf(target: number | 'flow', key?: string): number | undefined;
}

export interface ParsedStep {
  /** Position in the file, from 0. */
  index: number;
  /** The explicit id, or `s1`, `s2`... by position. */
  id: string;
  idDefaulted: boolean;
  /** The step's keys as the TOML parser gave them. */
  raw: Record<string, unknown>;
}

export interface ParsedFlow extends LineSource {
  /** Where the flow came from, for messages: a file path, `-` or a fleet file's path. */
  origin: string;
  /** The flow's own keys (everything but the steps). */
  flow: Record<string, unknown>;
  steps: ParsedStep[];
  /** Why the file couldn't be read at all, as a finding; the flow and steps are then empty. */
  syntax?: Finding;
}

const NO_LINES: LineSource = { lineOf: () => undefined };

const KEY_PATTERN = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*(?:\.|=)/;
const HEADER_PATTERN = /^\s*(\[\[?)\s*([^\]]*?)\s*\]\]?\s*(?:#.*)?$/;

function bareKey(text: string): string {
  return text.startsWith('"') || text.startsWith("'") ? text.slice(1, -1) : text;
}

/** What `scanFlowLines` looks for. */
export interface ScanOptions {
  /**
   * The table array holding the flow itself, for a flow inside a fleet file (`flow` for `[[flow]]`,
   * whose steps are `[[flow.step]]`). Without it the flow is the file: its keys come before any
   * header and its steps are `[[step]]`.
   */
  flowTable?: string;
  /** Which `[[<flowTable>]]` block, from 0. */
  flowIndex?: number;
}

/**
 * A light scan of TOML source for the lines of the flow's keys and its steps' headers and keys.
 * It looks at header lines and `key =` lines only, skips multi-line strings and comments, and
 * never fails: what it can't place has no line.
 */
export function scanFlowLines(source: string, options: ScanOptions = {}): LineSource {
  const flowTable = options.flowTable;
  const stepTable = flowTable === undefined ? 'step' : `${flowTable}.step`;
  const wantedFlow = options.flowIndex ?? 0;
  const flowKeys = new Map<string, number>();
  const stepHeaders: number[] = [];
  const stepKeys: Map<string, number>[] = [];
  let flowStart: number | undefined;
  /** What the lines now belong to: the flow's keys, a step, or something else. */
  let where: 'flow' | 'step' | 'other' = flowTable === undefined ? 'flow' : 'other';
  let seenFlowBlocks = -1;
  let inFlow = flowTable === undefined;
  let multiline: string | undefined;
  const lines = source.split(/\r?\n/);
  for (let at = 0; at < lines.length; at += 1) {
    const text = lines[at] ?? '';
    const number = at + 1;
    if (multiline !== undefined) {
      if (text.includes(multiline)) multiline = undefined;
      continue;
    }
    const header = HEADER_PATTERN.exec(text);
    if (header !== null) {
      const name = header[2] ?? '';
      if (flowTable !== undefined && name === flowTable) {
        seenFlowBlocks += 1;
        inFlow = seenFlowBlocks === wantedFlow;
        where = inFlow ? 'flow' : 'other';
        if (inFlow) flowStart = number;
      } else if (inFlow && name === stepTable) {
        stepHeaders.push(number);
        stepKeys.push(new Map());
        where = 'step';
      } else if (flowTable !== undefined && !name.startsWith(`${flowTable}.`)) {
        inFlow = false;
        where = 'other';
      } else {
        where = 'other';
        // A flow key written as a table (`[caps]`, `[flow.caps]`) is on its header's line.
        if (inFlow) {
          const own = flowTable === undefined ? name : name.slice(flowTable.length + 1);
          const key = bareKey(own.split('.')[0]?.trim() ?? '');
          if (!flowKeys.has(key)) flowKeys.set(key, number);
        }
      }
      continue;
    }
    const match = KEY_PATTERN.exec(text);
    if (match !== null) {
      const key = bareKey(match[1] ?? '');
      const target =
        where === 'flow' ? flowKeys : where === 'step' ? stepKeys[stepKeys.length - 1] : undefined;
      if (target !== undefined && !target.has(key)) target.set(key, number);
      for (const quote of ['"""', "'''"]) {
        const first = text.indexOf(quote);
        if (first !== -1 && text.indexOf(quote, first + 3) === -1) multiline = quote;
      }
    }
  }
  return {
    lineOf(target, key) {
      if (target === 'flow')
        return key === undefined ? flowStart : (flowKeys.get(key) ?? flowStart);
      const header = stepHeaders[target];
      if (key === undefined) return header;
      return stepKeys[target]?.get(key) ?? header;
    },
  };
}

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A flow that arrives as an already-parsed TOML table, such as a fleet file's `[[flow]]` with its
 * `[[flow.step]]`. `lines` says where things are; without it no finding has a line.
 */
export function parseFlowValue(
  value: unknown,
  origin: string,
  lines: LineSource = NO_LINES,
): ParsedFlow {
  const table = isTable(value) ? value : {};
  const { step: rawSteps, ...flow } = table;
  const items = Array.isArray(rawSteps) ? rawSteps : [];
  const steps: ParsedStep[] = items.map((item, index) => {
    const raw = isTable(item) ? item : {};
    const id = raw['id'];
    const given = typeof id === 'string' && id !== '';
    return { index, id: given ? id : `s${index + 1}`, idDefaulted: !given, raw };
  });
  const parsed: ParsedFlow = {
    origin,
    flow,
    steps,
    lineOf: (target, key) => lines.lineOf(target, key),
  };
  if (rawSteps !== undefined && !Array.isArray(rawSteps)) {
    parsed.syntax = {
      level: 'error',
      line: lines.lineOf('flow', 'step'),
      key: 'step',
      what: '`step` must be a list of steps',
      fix: 'write each step under its own `[[step]]` header',
    };
  }
  return parsed;
}

/** Parses a flow file's text. A TOML syntax error comes back as `syntax`, with its line. */
export function parseFlow(source: string, origin: string): ParsedFlow {
  const lines = scanFlowLines(source);
  let value: unknown;
  try {
    value = parse(source);
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    const detail = (error.message.split('\n')[0] ?? '').replace(/^Invalid TOML document: /, '');
    return {
      origin,
      flow: {},
      steps: [],
      lineOf: () => undefined,
      syntax: {
        level: 'error',
        line: error.line,
        what: `the file isn't valid TOML: ${detail}`,
        fix: `fix the syntax at line ${error.line}, column ${error.column}`,
      },
    };
  }
  return parseFlowValue(value, origin, lines);
}
