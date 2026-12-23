// Draws the Setup screen (P56): pure functions from facts to lines of coloured pieces, each with the
// columns a click finds.
import { fit, fitLine, lineWidth, pad, wrap } from '../lines.js';
import { NARROW, type Line, type Tone } from '../model.js';
import {
  agentId,
  OTHERS,
  type ButtonId,
  type ClickArea,
  type ClickTarget,
  type DrawnLine,
  type FoldId,
  type SetupAgent,
  type SetupGeometry,
  type SetupList,
  type SetupRow,
  type SetupView,
} from './types.js';

const len = (text: string): number => [...text].length;

/** The only way text from files reaches the screen: no escape sequences, no control characters. */
const clean = (text: string): string =>
  text
    /* eslint-disable no-control-regex */
    .replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[!-/]*[@-~]/g, '')
    .replace(/\u001b[!-/]*[0-~]/g, '')
    .replace(/\t/g, '  ')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
/* eslint-enable no-control-regex */

/** Cleaned text that must stay on one line. */
const oneLine = (text: string): string => clean(text).replace(/\n+/g, ' ');

/** A rule without its Markdown marks; `snake_case`, `2 * 3`, paths and globs stay. */
const plain = (rule: string): string => {
  const code: string[] = [];
  // Code is set aside first, so nothing in it is taken for a mark.
  const held = oneLine(rule).replace(/`([^`]+)`/g, (_, inner: string) => {
    code.push(inner);
    return `\u0000${code.length - 1}\u0000`;
  });
  return (
    held
      .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, '$1')
      .replace(/(?<=^|[\s("'[])\*\*(?=\S)(.+?)(?<=\S)\*\*(?=$|[\s.,;:!?)"'\]])/g, '$1')
      .replace(/(?<=^|[\s("'[])\*(?=[^\s*])([^*]*?[^\s*])\*(?=$|[\s.,;:!?)"'\]])/g, '$1')
      // eslint-disable-next-line no-control-regex
      .replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)] ?? '')
  );
};

/** Where the two sides are. */
export function setupGeometry(cols: number, rows: number): SetupGeometry {
  const h = Math.max(0, rows - 4);
  if (cols < NARROW) {
    const area = { x: 2, y: 2, w: Math.max(0, cols - 4), h };
    return { narrow: true, list: area, right: area };
  }
  // The list's inside, between its borders: 32 columns at 100, up to 40.
  const inside = Math.min(40, Math.floor(cols * 0.32));
  return {
    narrow: false,
    list: { x: 2, y: 2, w: inside - 2, h },
    right: { x: inside + 3, y: 2, w: cols - inside - 5, h },
  };
}

/** A line of the list or of the right side, padded to `width`; with a target, all of it is clicked. */
const drawn = (line: Line, width: number, target?: ClickTarget): DrawnLine => ({
  line: fitLine(line, width),
  areas: target ? [{ from: 0, to: width, target }] : [],
});

const selected = (line: Line): Line => line.map((s) => ({ ...s, selected: true }));

/** Every line of the list, `width` wide; `sel` is the picked row's id. */
export function listLines(
  list: SetupList,
  sel: string,
  othersOpen: boolean,
  width: number,
): DrawnLine[] {
  const all = [...list.here, ...list.others];
  const modelW = Math.max(6, ...all.map((r) => len(oneLine(r.model))));
  const longest = Math.max(0, ...all.map((r) => len(oneLine(r.name))));
  // The mark, the name's column, the model and ` !`: a long model narrows the name first.
  const nameW = Math.max(8, Math.min(width - 4 - modelW, Math.max(18, longest + 1)));

  const pick = (line: Line, id: string): DrawnLine => {
    const full = fitLine(line, width);
    return drawn(sel === id ? selected(full) : full, width, { kind: 'row', id });
  };
  const row = (r: SetupRow, indent: number): DrawnLine => {
    const id = agentId(r.name);
    const space = Math.max(2, nameW - indent);
    return pick(
      [
        { t: sel === id ? '› ' : '  ', tone: 'accent', bold: true },
        { t: ' '.repeat(indent) },
        { t: pad(fit(oneLine(r.name), space - 1), space), bold: sel === id },
        { t: fit(oneLine(r.model), Math.max(1, width - 4 - indent - space)), tone: 'muted' },
        ...(r.wrong ? [{ t: ' !', tone: 'bad' as const, bold: true }] : []),
      ],
      id,
    );
  };

  const out: DrawnLine[] = [
    drawn([{ t: `Agents (${list.here.length})`, tone: 'accent', bold: true }], width),
    ...list.here.map((r) => row(r, 0)),
  ];
  if (list.others.length > 0) {
    out.push(drawn([], width));
    out.push(
      pick(
        [
          ...(sel === OTHERS ? [{ t: '› ', tone: 'accent' as const, bold: true }] : []),
          { t: `${othersOpen ? '▾' : '▸'} ${list.others.length} more in other projects` },
        ],
        OTHERS,
      ),
    );
    if (othersOpen) out.push(...list.others.map((r) => row(r, 2)));
  }
  return out;
}

/** `text` wrapped under `first`, the next lines indented as far as `first` is wide. */
const hang = (first: Line, text: string, width: number, tone?: Tone): Line[] => {
  const indent = lineWidth(first);
  return wrap(text, Math.max(1, width - indent)).map((part, i) => [
    ...(i === 0 ? first : [{ t: ' '.repeat(indent) }]),
    tone ? { t: part, tone } : { t: part },
  ]);
};

/** A line that starts something of its own: a heading, a list item, a quote, a table row, a rule. */
const OWN_LINE = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|[>|]|-{3,}$|\*{3,}$)/;

/**
 * A description wrapped to the width: the lines of one paragraph or list item run on, whatever
 * width the file has; code between fences keeps its lines. No two blanks.
 */
const prose = (text: string, width: number): Line[] => {
  const blocks: { lead: number; text: string }[] = [];
  let fenced = false;
  // Whether the next line may go on where the last one ended.
  let runs = false;
  for (const raw of clean(text).trimEnd().split('\n')) {
    const line = raw.trim();
    const fence = /^(?:```|~~~)/.test(line);
    if (line === '') {
      if (blocks.length > 0 && blocks.at(-1)!.text !== '') blocks.push({ lead: 0, text: '' });
      runs = false;
      continue;
    }
    if (runs && !fence && !OWN_LINE.test(line)) {
      blocks.at(-1)!.text += ` ${line}`;
      continue;
    }
    const lead = Math.min(raw.length - raw.trimStart().length, Math.floor(width / 2));
    blocks.push({ lead, text: line });
    if (fence) fenced = !fenced;
    runs = !fenced && !fence && !/^(?:#{1,6}\s|\||-{3,}$|\*{3,}$)/.test(line);
  }
  return blocks.flatMap((one): Line[] => {
    if (one.text === '') return [[]];
    // The next lines of a list item stand under its words, not under its mark.
    const mark = /^(?:[-*+]|\d+[.)])\s+/.exec(one.text)?.[0] ?? '';
    return hang([{ t: ' '.repeat(3 + one.lead) + mark }], one.text.slice(mark.length), width);
  });
};

const numbered = (rules: string[], width: number): Line[] =>
  rules.flatMap((rule, i) => hang([{ t: `   ${i + 1}. ` }], plain(rule), width));

/** Names in a column, each with its text wrapped beside it. */
const table = (
  rows: { name: string; text: string }[],
  width: number,
  tone: Tone | undefined,
): Line[] => {
  const longest = Math.max(0, ...rows.map((r) => len(oneLine(r.name))));
  const space = Math.min(longest + 3, Math.floor(width / 2));
  return rows.flatMap((r) =>
    hang(
      [{ t: `   ${pad(fit(oneLine(r.name), space - 1), space)}` }],
      oneLine(r.text),
      width,
      tone,
    ),
  );
};

/** Every line of an agent, `width` wide, with the folds in `open` open. */
export function agentLines(
  agent: SetupAgent,
  open: ReadonlySet<FoldId>,
  width: number,
): DrawnLine[] {
  const out: DrawnLine[] = [];
  const add = (lines: Line[], target?: ClickTarget): void => {
    for (const line of lines) out.push(drawn(line, width, target));
  };
  let blank = false;
  const gap = (): void => {
    if (!blank) add([[]]);
    blank = true;
  };
  const block = (lines: Line[]): void => {
    if (lines.length === 0) return;
    add(lines);
    blank = false;
  };

  block([[{ t: oneLine(agent.name), bold: true }]]);
  // Why it can't run, or that it is paused, comes before anything else.
  if (agent.notices.length > 0) {
    block(
      agent.notices.flatMap((n) => {
        const mark =
          n.kind === 'wrong'
            ? { t: '! ', tone: 'bad' as const, bold: true }
            : { t: '‖ ', tone: 'wait' as const, bold: true };
        return [
          ...hang([mark], oneLine(n.text), width),
          ...hang([{ t: '  ' }], `Tell your session: "${oneLine(n.tell)}".`, width),
        ];
      }),
    );
    gap();
  }
  const about = oneLine(agent.about).trim();
  if (about !== '') {
    const [one = '', ...rest] = wrap(about, width);
    block([one, ...(rest.length > 0 ? [fit(rest.join(' '), width)] : [])].map((t) => [{ t }]));
  }
  gap();
  if (agent.facts.length > 0) {
    block(
      agent.facts.flatMap((f) =>
        hang(
          [{ t: pad(oneLine(f.label), 11), tone: 'muted' }],
          oneLine(f.value),
          width,
          f.bad ? 'bad' : undefined,
        ),
      ),
    );
    gap();
  }

  const fold = (id: FoldId, title: string, body: () => Line[]): void => {
    const isOpen = open.has(id);
    const lines: Line[] = [[{ t: `${isOpen ? '▾' : '▸'} `, tone: 'accent' }, { t: title }]];
    if (isOpen) {
      const inside = body();
      lines.push(...(inside.length > 0 ? inside : [[{ t: '   none', tone: 'muted' as const }]]));
    }
    add(lines, { kind: 'fold', id });
    blank = false;
  };
  fold('rules', `Its rules (${agent.rules.length})`, () => numbered(agent.rules, width));
  const others = agent.otherRules.reduce((n, g) => n + g.rules.length, 0);
  if (others > 0)
    fold('other', `Other rules it gets here (${others})`, () =>
      agent.otherRules.flatMap((g) => [
        ...hang([{ t: '   ' }], oneLine(g.title), width, 'muted'),
        ...numbered(g.rules, width),
      ]),
    );
  fold('can', `What it can do (${agent.can.length})`, () =>
    table(
      agent.can.map((c) => ({ name: c.name, text: c.what })),
      width,
      'muted',
    ),
  );
  if (agent.description.trim() !== '')
    fold('about', 'Its whole description', () => prose(agent.description, width));
  const flows = agent.usedIn.length;
  fold('used', `Where it is used (${flows} flow${flows === 1 ? '' : 's'})`, () =>
    table(
      agent.usedIn.map((u) => ({ name: u.flow, text: u.steps.join('; ') })),
      width,
      undefined,
    ),
  );

  gap();
  block(
    wrap(`To change it, tell your session: "${oneLine(agent.change)}".`, width).map((t) => [
      { t, tone: 'muted' },
    ]),
  );
  return out;
}

/** Paragraphs wrapped to `width`; an empty one is a blank line. */
const paragraphs = (texts: string[], width: number, tone?: Tone): DrawnLine[] =>
  texts.flatMap((text) =>
    wrap(text, Math.max(1, width)).map((t) => drawn([tone ? { t, tone } : { t }], width)),
  );

/** What the right side says for the row `▸ N more in other projects`. */
export function othersLines(count: number, open: boolean, width: number): DrawnLine[] {
  const one = count === 1;
  return paragraphs(
    [
      `${count} agent${one ? ' works' : 's work'} only in other projects.`,
      `enter or a click ${open ? 'hides' : 'shows'} ${one ? 'it' : 'them'}.`,
    ],
    width,
  );
}

/** What the right side says when no agent is set up. */
export function emptyLines(width: number): DrawnLine[] {
  return paragraphs(
    [
      'No agents are set up for this project yet, and that is fine:',
      'you can give jobs to a model without any setup.',
      '',
      'To make an agent, tell your session, for example:',
      '"create a reviewer that checks every change I make"',
    ],
    width,
  );
}

/** One plain message: reading, or what went wrong. */
export function messageLines(text: string, bad: boolean, width: number): DrawnLine[] {
  return paragraphs(clean(text).split('\n'), width, bad ? 'bad' : 'dim');
}

/** The help: what the screen is, then every key, the mouse and the marks. */
export function helpLines(width: number): DrawnLine[] {
  const heading = (text: string): DrawnLine[] => [
    drawn([], width),
    drawn([{ t: text, tone: 'accent', bold: true }], width),
  ];
  const entries = (rows: [string, string][]): DrawnLine[] =>
    rows.flatMap(([key, means]) =>
      hang([{ t: pad(key, 18), tone: 'accent', bold: true }], means, width).map((line) =>
        drawn(line, width),
      ),
    );
  return [
    ...paragraphs(
      [
        'Setup shows the agents you have and what each may do.',
        'You change them by telling your session.',
      ],
      width,
    ),
    ...heading('Keys'),
    ...entries([
      ['↑ ↓', 'pick an agent, or move on the right side'],
      ['enter', 'open the picked agent or ▸ line, or close it'],
      ['esc', 'go back'],
      ['tab', 'back to Work'],
      ['pgup pgdn', 'move a page'],
      ['home end', 'go to the first or the last line'],
      ['?', 'show or hide this help'],
      ['q', 'close'],
    ]),
    ...heading('Mouse'),
    ...entries([
      ['click a row', 'pick that agent'],
      ['click a ▸ line', 'open or close it'],
      ['wheel', 'scroll'],
      ['click a key', 'in the last line: the same as pressing it'],
      ['click what waits', 'go to what waits for you, on Work'],
    ]),
    ...heading('Marks'),
    ...entries([
      ['!', "something is wrong: the agent can't run"],
      ['‖', 'the agent is paused'],
      ['▸', 'there is more to open (▾ when it is open)'],
    ]),
  ];
}

/** Line 0: the button back, where you are, and at the right end what works and waits. */
function header(view: SetupView, narrow: boolean): DrawnLine {
  const toList = narrow && view.side === 'right';
  const button = toList ? '[ ← List ]' : '[ ← Work ]';
  const picked = oneLine(view.picked);
  const title = toList && picked !== '' ? picked : `Setup · ${oneLine(view.name)}`;

  const { working, waiting } = view.facts;
  const busy: Line = working > 0 ? [{ t: `● ${working} working`, tone: 'run' }] : [];
  const waits: Line =
    waiting > 0
      ? [{ t: `${waiting} wait${waiting === 1 ? 's' : ''} for you`, tone: 'wait', bold: true }]
      : [];
  let right: Line =
    working > 0 && waiting > 0
      ? [...busy, { t: ' · ', tone: 'dim' }, ...waits]
      : working > 0 || waiting > 0
        ? [...busy, ...waits]
        : [{ t: 'nothing runs', tone: 'muted' }];

  // The space before the button, the button and the three after it.
  const start = len(button) + 4;
  const room = (): number =>
    view.cols - start - (right.length > 0 ? lineWidth(right) + 3 : 0); /* gap and edge */
  if (len(title) > room() && working > 0) right = waits;
  const shown = fit(title, room());
  const gap = Math.max(0, view.cols - start - len(shown) - lineWidth(right) - 1);

  const area = (from: number, width: number, id: ButtonId): ClickArea => ({
    from,
    to: from + width,
    target: { kind: 'button', id },
  });
  const areas = [area(1, len(button), toList ? 'list' : 'work')];
  if (waiting > 0) {
    const w = lineWidth(waits);
    areas.push(area(view.cols - 1 - w, w, 'waiting'));
  }
  return {
    line: fitLine(
      [
        { t: ' ' },
        { t: button, tone: 'accent', bold: true },
        { t: '   ' },
        { t: shown, bold: true },
        { t: ' '.repeat(gap) },
        ...right,
      ],
      view.cols,
    ),
    areas,
  };
}

/** The last line: only the keys that work now; each can be clicked. */
function keys(view: SetupView, narrow: boolean): DrawnLine {
  const move = view.side === 'list' ? 'pick' : narrow ? 'scroll' : 'line';
  const hints: [string, string, ButtonId?][] = view.help
    ? [
        ['esc', 'back', 'back'],
        ['↑↓', 'scroll'],
      ]
    : [
        ['↑↓', move],
        ['enter', 'open', 'enter'],
        ['esc', 'back', 'back'],
        ['?', 'help', 'help'],
        ['q', 'close', 'close'],
      ];
  const line: Line = [{ t: ' ' }];
  const areas: ClickArea[] = [];
  for (const [key, label, id] of hints) {
    const from = lineWidth(line);
    line.push({ t: key, tone: 'accent', bold: true }, { t: ` ${label}`, tone: 'muted' });
    // The mouse does what the keys do: help opens, and everything goes back, by a click too.
    if (id) areas.push({ from, to: lineWidth(line), target: { kind: 'button', id } });
    if (key === '↑↓') {
      areas.push({ from, to: from + 1, target: { kind: 'button', id: 'up' } });
      areas.push({ from: from + 1, to: from + 2, target: { kind: 'button', id: 'down' } });
    }
    line.push({ t: '   ' });
  }
  return { line: fitLine(line, view.cols), areas };
}

/** The whole screen: exactly `rows` lines of `cols` columns, their areas counted in the screen. */
export function drawSetup(view: SetupView): DrawnLine[] {
  const g = setupGeometry(view.cols, view.rows);
  const listSide = { area: g.list, lines: view.list, top: view.listTop, cursor: undefined };
  const rightSide = { area: g.right, lines: view.right, top: view.rightTop, cursor: view.cursor };
  const sides = !g.narrow
    ? [listSide, rightSide]
    : [view.side === 'list' && !view.help ? listSide : rightSide];

  const border = (left: string, joint: string, right: string): DrawnLine => ({
    line: fitLine(
      [{ t: left + sides.map((s) => '─'.repeat(s.area.w + 2)).join(joint) + right, tone: 'dim' }],
      view.cols,
    ),
    areas: [],
  });

  const body = Array.from({ length: g.list.h }, (_, y): DrawnLine => {
    const line: Line = [{ t: '│', tone: 'dim' }];
    const areas: ClickArea[] = [];
    for (const side of sides) {
      const { x, w, h } = side.area;
      const at = side.top + y;
      const one = side.lines[at];
      const content = fitLine(one?.line ?? [], w);
      for (const a of one?.areas ?? [])
        areas.push({ from: x + a.from, to: x + Math.min(a.to, w), target: a.target });
      const more =
        y === 0 && side.top > 0
          ? '▴'
          : y === h - 1 && side.top + h < side.lines.length
            ? '▾'
            : undefined;
      line.push(
        { t: ' ' },
        ...(side.cursor === at && one ? selected(content) : content),
        { t: ' ' },
        more ? { t: more, tone: 'muted' } : { t: '│', tone: 'dim' },
      );
    }
    return { line: fitLine(line, view.cols), areas };
  });

  const all = [
    header(view, g.narrow),
    border('┌', '┬', '┐'),
    ...body,
    border('└', '┴', '┘'),
    keys(view, g.narrow),
  ];
  return Array.from(
    { length: view.rows },
    (_, i) => all[i] ?? { line: fitLine([], view.cols), areas: [] },
  );
}
