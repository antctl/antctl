// The right side of the Setup screen (P56): every line of an agent, a flow, a flow's step, a job, and
// of the models and plans. Pure functions from facts to lines whose names and `▸` lines a click finds.
import { COMMAND, PRODUCT_NAME } from '../../name.js';
import { fit, lineWidth, pad, wrapParts, wrapText } from '../lines.js';
import { clockText, type Line } from '../model.js';
import { tokensText } from '../../scorecard/tokens.js';
import {
  drawn,
  hang,
  hangSpans,
  linked,
  numbered,
  oneLine,
  plain,
  prose,
  type Span,
} from './text.js';
import type {
  ClickTarget,
  DrawnLine,
  FoldId,
  ItemId,
  Piece,
  SetupAgent,
  SetupFact,
  SetupFlow,
  SetupItem,
  SetupJob,
  SetupModels,
  SetupNotice,
  SetupStep,
  SetupSuggest,
} from './types.js';

const len = (text: string): number => [...text].length;
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Lines put under each other, with one blank between blocks at most. */
class Page {
  readonly lines: DrawnLine[] = [];
  private blank = true;

  constructor(
    readonly width: number,
    private readonly open: ReadonlySet<FoldId>,
  ) {}

  gap(): void {
    if (!this.blank) this.lines.push(drawn([], this.width));
    this.blank = true;
  }

  block(lines: readonly Span[][], target?: ClickTarget): void {
    if (lines.length === 0) return;
    for (const line of lines) this.lines.push(drawn(line, this.width, target));
    this.blank = false;
  }

  /** The name at the top, and at its right end a word about it when there is room. */
  title(name: string, right = ''): void {
    const title = oneLine(name);
    const room = this.width - len(title) - len(right);
    if (right === '') return this.block([[{ t: title, bold: true }]]);
    if (room < 2) {
      return this.block([[{ t: title, bold: true }], ...hang([], right, this.width, 'muted')]);
    }
    this.block([[{ t: title, bold: true }, { t: ' '.repeat(room) }, { t: right, tone: 'muted' }]]);
  }

  /** What it is for: two lines at most. */
  about(text: string): void {
    const about = oneLine(text).trim();
    if (about === '') return;
    const [one, ...rest] = wrapParts(about, this.width);
    const more = rest.map((part, i) => (i === 0 ? '' : (part.join ?? ' ')) + part.text).join('');
    this.block([
      [{ t: one?.text ?? '' }],
      ...(rest.length > 0 ? [[{ t: fit(more, this.width), join: rest[0]!.join ?? ' ' }]] : []),
    ]);
  }

  /** Why it can't run, or that it is paused: before anything else. */
  notices(notices: readonly SetupNotice[]): void {
    if (notices.length === 0) return;
    this.block(
      notices.flatMap((n) => {
        const mark =
          n.kind === 'wrong'
            ? { t: '! ', tone: 'bad' as const, bold: true }
            : { t: '‖ ', tone: 'wait' as const, bold: true };
        return [
          ...hang([mark], oneLine(n.text), this.width),
          ...hang([{ t: '  ' }], `Tell your session: "${oneLine(n.tell)}".`, this.width),
        ];
      }),
    );
    this.gap();
  }

  /** Labelled lines, their values in one column. */
  facts(facts: readonly SetupFact[], space = 11): void {
    this.block(
      facts.flatMap((f) =>
        hangSpans(
          [{ t: `${pad(oneLine(f.label), space - 1)} `, tone: 'muted' }],
          [
            ...linked(
              [{ t: f.value, ...(f.to === undefined ? {} : { to: f.to }) }],
              f.bad ? 'bad' : undefined,
            ),
            ...(f.side ? [{ t: `  ${oneLine(f.side)}`, tone: 'muted' as const }] : []),
          ],
          this.width,
        ),
      ),
    );
  }

  /** A `▸` line, and when it is open what is behind it. */
  fold(id: FoldId, title: string, body: () => Span[][], indent = 0): void {
    const isOpen = this.open.has(id);
    const lines: Span[][] = [
      [{ t: `${' '.repeat(indent)}${isOpen ? '▾' : '▸'} `, tone: 'accent' }, { t: title }],
    ];
    if (isOpen) {
      const inside = body();
      lines.push(...(inside.length > 0 ? inside : [[{ t: '   none', tone: 'muted' as const }]]));
    }
    this.block(lines, { kind: 'fold', id });
  }

  last(text: string): void {
    this.gap();
    this.block(wrapText(text, this.width, { tone: 'muted' }));
  }
}

/** Names in a column, each with its text wrapped beside it. */
const table = (
  rows: readonly { name: string; text: string; to?: ItemId; muted?: boolean }[],
  width: number,
): Span[][] => {
  const longest = Math.max(0, ...rows.map((r) => len(oneLine(r.name))));
  const space = Math.min(longest + 3, Math.floor(width / 2));
  return rows.flatMap((r) => {
    const name = fit(oneLine(r.name), space - 1);
    const first: Span[] = [
      { t: '   ' },
      ...linked([{ t: name, ...(r.to === undefined ? {} : { to: r.to }) }]),
      { t: ' '.repeat(Math.max(1, space - len(name))) },
    ];
    return hang(first, oneLine(r.text), width, r.muted ? 'muted' : undefined);
  });
};

const usedFold = (page: Page, usedIn: SetupAgent['usedIn']): void =>
  page.fold('used', `Where it is used (${plural(usedIn.length, 'flow')})`, () =>
    table(
      usedIn.map((u) => ({
        name: u.flow,
        text: u.steps.join('; '),
        to: `flow:${u.flow}` as const,
      })),
      page.width,
    ),
  );

function agentPage(page: Page, agent: SetupAgent): void {
  const { width } = page;
  page.title(agent.name);
  page.notices(agent.notices);
  page.about(agent.about);
  page.gap();
  page.facts(agent.facts);
  page.gap();
  page.fold('rules', `Its rules (${agent.rules.length})`, () => numbered(agent.rules, width));
  const others = agent.otherRules.reduce((n, g) => n + g.rules.length, 0);
  if (others > 0) {
    page.fold('other', `Other rules it gets here (${others})`, () =>
      agent.otherRules.flatMap((g) => [
        ...hang([{ t: '   ' }], oneLine(g.title), width, 'muted'),
        ...numbered(g.rules, width),
      ]),
    );
  }
  page.fold('can', `What it can do (${agent.can.length})`, () =>
    table(
      agent.can.map((c) => ({ name: c.name, text: c.what, muted: true })),
      width,
    ),
  );
  if (agent.description.trim() !== '') {
    page.fold('about', 'Its whole description', () => prose(agent.description, width));
  }
  usedFold(page, agent.usedIn);
  page.last(`To change it, tell your session: "${oneLine(agent.change)}".`);
}

/** The steps of a flow, one line each: its number, its id, who does it, and the ways not on. */
function stepRows(page: Page, steps: readonly SetupStep[]): void {
  const { width } = page;
  const numberW = String(steps.length).length + 2;
  const idW = Math.min(20, Math.max(0, ...steps.map((s) => len(oneLine(s.id)))) + 2);
  const most = Math.max(10, Math.floor((width - numberW - idW) * 0.55));
  const whoW = Math.min(most, Math.max(0, ...steps.map((s) => len(oneLine(s.who.t)))) + 2);
  const before = numberW + 2 + idW + whoW;
  steps.forEach((step, index) => {
    const id = fit(oneLine(step.id), idW - 1);
    const who = fit(oneLine(step.who.t), whoW - 1);
    const line: Span[] = [
      { t: `${String(index + 1).padStart(numberW)}  `, tone: 'muted' },
      { t: pad(id, idW) },
      ...linked(
        [{ t: who, ...(step.who.to === undefined ? {} : { to: step.who.to }) }],
        step.who.to === undefined ? 'muted' : undefined,
      ),
      { t: ' '.repeat(Math.max(1, whoW - len(who))) },
    ];
    const ways = oneLine(step.ways);
    const target = { kind: 'step', index } as const;
    // Beside the names when there is room for a few words, else under them.
    if (ways === '') page.block([line], target);
    else if (width - before >= 22) page.block(hang(line, ways, width, 'muted'), target);
    else
      page.block([line, ...hang([{ t: ' '.repeat(numberW + 4) }], ways, width, 'muted')], target);
  });
}

/** That nothing starts by itself while the background helper is off, and how to turn it on. */
function helperLine(page: Page, command: string): void {
  page.gap();
  page.block([
    ...hang(
      [{ t: '! ', tone: 'bad', bold: true }],
      "The background helper is off, so it won't start.",
      page.width,
    ),
    ...hang([{ t: '  ' }], `Turn it on: ${command}`, page.width),
  ]);
}

function flowPage(page: Page, flow: SetupFlow): void {
  page.title(flow.name, flow.starts);
  page.notices(flow.notices);
  page.about(flow.about);
  page.gap();
  stepRows(page, flow.steps);
  page.gap();
  page.facts([...flow.facts, { label: 'Used', value: flow.used }]);
  if (flow.helperOff !== undefined) helperLine(page, flow.helperOff);
  page.gap();
  if (flow.input !== '') {
    page.fold('input', 'What it starts from', () =>
      hang([{ t: '   ' }], oneLine(flow.input), page.width),
    );
  }
  if (flow.steps.length > 0) {
    const names = flow.steps.some((step) => step.who.to !== undefined);
    page.last(`Click a step to open it${names ? ', or a name to go there' : ''}.`);
  }
}

/** The first sentence of a text, on one line. */
const firstOf = (text: string): string =>
  /^.*?[.!?](?=\s|$)/.exec(oneLine(text))?.[0] ?? oneLine(text);

function stepPage(page: Page, flow: SetupFlow, index: number): void {
  const { width } = page;
  const step = flow.steps[index]!;
  page.title(`${flow.name} › step ${index + 1}, ${step.id}`);
  page.gap();
  const label = (text: string): Line => [{ t: pad(text, 11), tone: 'muted' }];
  page.block(hangSpans(label('Who'), linked(step.whoLong), width));
  page.facts(step.models);
  if (step.does !== '') {
    const first = firstOf(step.does);
    const whole = first === oneLine(step.does).trim();
    page.block(hang(label(step.doesLabel), whole ? first : plain(first), width));
    if (!whole) page.fold('whole', 'the whole text', () => prose(step.does, width), 11);
  }
  page.facts([
    ...(step.gets.length > 0 ? [{ label: 'Gets', value: step.gets.join(', ') }] : []),
    ...(step.gives.length > 0 ? [{ label: 'Gives', value: step.gives.join(', ') }] : []),
    ...(step.mayUse === '' ? [] : [{ label: 'May use', value: step.mayUse }]),
  ]);
  step.then.forEach((way, i) => {
    const text = `${way.when === '' ? '' : `${way.when}: `}${way.text}`;
    page.block(
      hang(label(i === 0 ? 'Then' : ''), oneLine(text), width),
      way.step === undefined || way.step === index ? undefined : { kind: 'step', index: way.step },
    );
  });
  if (step.trouble.length > 0) {
    page.gap();
    const space = Math.max(...step.trouble.map((one) => len(one.label))) + 3;
    page.facts(step.trouble, Math.min(space, Math.floor(width * 0.6)));
  }
  const button = (at: number, text: string): Span => ({
    t: text,
    tone: 'accent',
    bold: true,
    to: { kind: 'step', index: at, beside: true },
  });
  const most = Math.floor(width / 2) - 1;
  const name = (at: number): string => fit(oneLine(flow.steps[at]!.id), Math.max(4, most - 9));
  const left = index > 0 ? [button(index - 1, `[ ‹ ${index} ${name(index - 1)} ]`)] : [];
  const right =
    index + 1 < flow.steps.length
      ? [button(index + 1, `[ ${index + 2} ${name(index + 1)} › ]`)]
      : [];
  if (left.length + right.length === 0) return;
  page.gap();
  const between = Math.max(1, width - lineWidth(left) - lineWidth(right));
  page.block([[...left, { t: ' '.repeat(between) }, ...right]]);
}

function jobPage(page: Page, job: SetupJob): void {
  page.title(job.name);
  page.notices(job.notices);
  page.about(job.about);
  page.gap();
  page.facts(job.facts);
  if (job.helperOff !== undefined) helperLine(page, job.helperOff);
  page.gap();
  if (job.steps.trim() !== '') {
    page.fold('steps', 'What it does, step by step', () => prose(job.steps, page.width));
  }
  if (job.usedIn.length > 0) usedFold(page, job.usedIn);
  page.last(`To change it, tell your session: "${oneLine(job.change)}".`);
}

function modelsPage(page: Page, models: SetupModels): void {
  const { width } = page;
  page.title('Models and plans');
  const longest = Math.max(0, ...models.plans.flatMap((p) => p.models.map((m) => len(m.name))));
  const space = Math.min(longest + 3, Math.floor(width / 3));
  for (const plan of models.plans) {
    page.gap();
    const name: Span[] = [{ t: `${oneLine(plan.name)}   `, bold: true }];
    const state: Span[] = [{ t: plan.state, tone: plan.bad ? 'wait' : 'text' }];
    const room = width - lineWidth(name) - lineWidth(state) - len(plan.resets);
    if (room >= 2) {
      page.block([[...name, ...state, { t: ' '.repeat(room) }, { t: plan.resets, tone: 'muted' }]]);
    } else {
      const more: Piece[] = plan.resets === '' ? [] : [{ t: `   ${plan.resets}` }];
      page.block(hangSpans(name, [...state, ...linked(more, 'muted')], width));
    }
    for (const model of plan.models) {
      const shown = fit(oneLine(model.name), space - 1);
      page.block(hangSpans([{ t: '   ' }, { t: pad(shown, space) }], linked(model.users), width));
    }
  }
  page.gap();
  if (models.unused.length > 0) {
    page.fold('unused', `${plural(models.unused.length, 'model')} nobody uses`, () =>
      table(
        models.unused.map((one) => ({ name: one.name, text: one.plan, muted: true })),
        width,
      ),
    );
  }
  page.last('To change who uses what, tell your session: "let reviewer use another model".');
}

/** Suggest flows (P68): what it is, what it would read and use, and the two answers. */
function suggestPage(page: Page, one: SetupSuggest): void {
  const { width } = page;
  const { now } = one;
  const over = now.state !== 'looking' && now.state !== 'asks' && one.last !== undefined;
  page.title('Suggest flows', over ? `last looked on ${one.last}` : '');
  page.gap();
  const say = (text: string, tone?: Line[number]['tone']): void =>
    page.block(wrapText(oneLine(text), width, { tone }));
  say(
    PRODUCT_NAME +
      ' can look at how you worked in this folder before, and suggest flows, agents and jobs that fit. Nothing is made until you say yes to a suggestion.',
  );
  page.gap();
  if (one.problem !== undefined) {
    say(`It couldn't start: ${one.problem}`, 'bad');
    page.gap();
  }
  if (now.state === 'counting') {
    return say(
      'Counting what there is to read. With many past sessions this takes some seconds…',
      'dim',
    );
  }
  if (now.state === 'starting') return say('Starting…', 'run');
  if (now.state === 'failed') return say(`It can't tell what there is to read: ${now.why}`, 'bad');
  if (now.state === 'no-model') {
    return say(`No model is ready to read it. Run \`${COMMAND} doctor\` to see why.`, 'wait');
  }
  if (now.state !== 'ready' && now.state !== 'looking' && now.state !== 'asks') {
    return say(`There is nothing ${one.last === undefined ? '' : 'new '}to read here.`, 'muted');
  }
  if (now.state === 'looking') {
    say(`It has been looking since ${clockText(now.since)}. This takes a few minutes.`, 'run');
    return say(whereTo(one.session), 'muted');
  }
  if (now.state === 'asks') {
    return say(
      now.session === undefined
        ? 'The suggestions are ready. They wait for your next agent session in this folder.'
        : `The suggestions are ready. They wait for you in '${now.session}'.`,
      'wait',
    );
  }
  const reads = [
    ...(now.sessions > 0 ? [plural(now.sessions, 'past session')] : []),
    ...(now.commits > 0 ? [plural(now.commits, 'commit')] : []),
  ];
  page.facts([
    { label: 'Reads', value: reads.join(', ') || "this folder's instruction files" },
    {
      label: 'Uses',
      value: `about ${tokensText(now.tokens)} tokens${now.models.length > 0 ? `, mostly on ${now.models.join(' and ')}` : ''}`,
    },
  ]);
  page.gap();
  say(whereTo(one.session));
  page.gap();
  if (one.answer === 'no' && one.last === undefined) {
    say('You said not now, so no session asks about it here. You can still start it.', 'muted');
    page.gap();
  }
  const button = (text: string, answer: 'yes' | 'no'): Span => ({
    t: text,
    tone: 'accent',
    bold: true,
    to: { kind: 'suggest', answer },
  });
  page.block([
    [
      button('[ Start ]', 'yes'),
      ...(one.answer !== undefined ? [] : [{ t: '   ' }, button('[ Not now ]', 'no')]),
    ],
  ]);
}

/** Where the suggestions will be. */
const whereTo = (session: string | undefined): string =>
  session === undefined
    ? 'The suggestions go to your next agent session in this folder.'
    : `The suggestions go to your session '${session}'.`;

/** Every line of a picked item, or of one of its steps, `width` wide, with `open` folds open. */
export function itemLines(
  item: SetupItem,
  step: number | undefined,
  open: ReadonlySet<FoldId>,
  width: number,
): DrawnLine[] {
  const page = new Page(width, open);
  if (item.kind === 'agent') agentPage(page, item.agent);
  else if (item.kind === 'job') jobPage(page, item.job);
  else if (item.kind === 'models') modelsPage(page, item.models);
  else if (item.kind === 'suggest') suggestPage(page, item.suggest);
  else if (step !== undefined && item.flow.steps[step]) stepPage(page, item.flow, step);
  else flowPage(page, item.flow);
  return page.lines;
}
