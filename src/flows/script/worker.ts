// One replay of a flow script (P74), in a process of its own that ends with it. It reads the script
// and the calls that are finished, in the order they finished, runs the script from the top, answers
// each finished call in that order, letting the script go as far as it can between two, and writes
// the calls nobody has answered yet, or how the script ended. Nothing here waits: a script whose
// calls are all still at work has nothing left to do, and that is how this process ends.
//
// The script sees only what is given to it here: no files, network, clock or random numbers, so the
// same finished calls always lead to the same place. That stops mistakes. It isn't a security wall.
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { BUILT_IN_REVIEW, REVIEW_SHAPE } from '../../review/shape.js';
import { shapeProblem } from './shape.js';

/** What the parent writes to stdin. */
export interface ReplayInput {
  /** For the errors it makes: `review.js`. */
  file: string;
  source: string;
  input: string;
  finished: { id: string; step: string; value: unknown }[];
  /** What was done before the plan was changed (P74 phase 3). */
  before: unknown[];
  /** The parts of the project (P74 phase 2). */
  parts: unknown[];
}

/** What it writes to stdout. */
export interface ReplayOutput {
  state: 'waiting' | 'done' | 'failed';
  /** What the script returned, or why it failed. */
  value?: unknown;
  why?: string;
  /** The calls not finished, in the order asked. */
  calls: Record<string, unknown>[];
  /** Calls the script no longer waits for (`first`). */
  dropped: string[];
  logs: string[];
  /** Finished calls it never asked for: only after an edit. */
  unused: string[];
}

type Open = { resolve: (value: unknown) => void; call: Record<string, unknown> };

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Keys in a fixed order, so the order a script writes its options in never makes another call. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, one]) => one !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, one]) => [key, canonical(one)]),
  );
}

const TOOLS: readonly string[] = ['none', 'read', 'edit', 'shell', 'full'];
const EFFORT: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The options each call takes; another one is a mistake worth saying. */
const OPTIONS: Record<string, readonly string[]> = {
  agent: [
    'who',
    'tools',
    'gives',
    'effort',
    'fallback',
    'own_setup',
    'label',
    'shared',
    'copy',
    'in',
    'changes',
    'review',
  ],
  open: [
    'tools',
    'gives',
    'effort',
    'fallback',
    'own_setup',
    'label',
    'shared',
    'copy',
    'in',
    'does',
  ],
  cmd: ['label', 'shared', 'in'],
  ask: ['answers', 'after', 'then', 'label'],
  wait: ['label'],
  part: ['label', 'shared', 'in'],
  merge: ['label'],
};

export async function replay(data: ReplayInput): Promise<ReplayOutput> {
  const open = new Map<string, Open>();
  const times = new Map<string, number>();
  /** Finished before the script asked: only after an edit, answered as soon as it asks. */
  const early = new Map<string, unknown>();
  const dropped = new Set<string>();
  const logs: string[] = [];
  /** The step each finished call was, so a copy can be named by the value its maker gave. */
  /** The call behind each promise a script holds; a later turn of a talk gets its id when it is asked. */
  const callOf = new WeakMap<object, { id?: string; off?: boolean }>();
  let group: string | undefined;
  let ended: { state: 'done' | 'failed'; value?: unknown; why?: string } | undefined;

  const context = vm.createContext(Object.create(null) as object, {
    codeGeneration: { strings: false, wasm: false },
  });
  /** A value made inside the script's own world, so `Array.isArray` and the like hold there. */
  const parse = vm.runInContext('JSON.parse', context) as (text: string) => unknown;
  const inside = (value: unknown): unknown =>
    value === undefined || value === null ? null : parse(JSON.stringify(value));
  const Failure = vm.runInContext('Error', context) as ErrorConstructor;
  const wrong = (what: string): never => {
    throw new Failure(what);
  };

  const checkText = (what: string, text: unknown): string =>
    typeof text === 'string' && text.trim() !== '' ? text : wrong(`${what} needs a text first`);
  const checkOptions = (what: string, given: unknown): Record<string, unknown> => {
    if (given === undefined || given === null) return {};
    if (typeof given !== 'object' || Array.isArray(given)) {
      return wrong(`${what}'s options are an object, e.g. { label: 'plan' }`);
    }
    const allowed = OPTIONS[what]!;
    const unknown = Object.keys(given).find((key) => !allowed.includes(key));
    if (unknown !== undefined) {
      wrong(`${what} has no option "${unknown}"; it takes ${allowed.join(', ')}`);
    }
    for (const [key, value] of Object.entries(given)) {
      if (value === undefined) {
        if (key === 'in') continue;
        wrong(`${what}'s ${key} is empty`);
      }
      if (['shared', 'copy', 'changes'].includes(key) && typeof value !== 'boolean') {
        wrong(`${what}'s ${key} is true or false, not ${JSON.stringify(value)}`);
      }
      const words = { tools: TOOLS, effort: EFFORT }[key];
      if (words !== undefined && !words.includes(value as string)) {
        wrong(`${what}'s ${key} is one of ${words.join(', ')}, not ${JSON.stringify(value)}`);
      }
      if (
        key === 'fallback' &&
        typeof value !== 'string' &&
        !(Array.isArray(value) && value.every((one) => typeof one === 'string'))
      ) {
        wrong(
          `${what}'s fallback is a list of models, a group or 'none', not ${JSON.stringify(value)}`,
        );
      }
      if (
        key === 'own_setup' &&
        !['all', 'project', 'skills', 'none'].includes(value as string) &&
        !(Array.isArray(value) && value.every((one) => typeof one === 'string'))
      ) {
        wrong(
          `${what}'s own_setup is 'all', 'project', 'skills', 'none' or a list of names, not ${JSON.stringify(value)}`,
        );
      }
      if (key === 'review' && value !== BUILT_IN_REVIEW) {
        wrong(`${what}'s review is '${BUILT_IN_REVIEW}', not ${JSON.stringify(value)}`);
      }
      if (['label', 'does', 'after', 'then'].includes(key) && typeof value !== 'string') {
        wrong(`${what}'s ${key} is a text, not ${JSON.stringify(value)}`);
      }
    }
    // `in` is kept when it is empty, which is a mistake of its own.
    return { ...JSON.parse(JSON.stringify(given)), ...('in' in given ? { in: given.in } : {}) };
  };
  /** `{ in: x }`: the copy an agent's answer names, or its name. */
  const copyOf = (what: string, value: unknown): string | undefined => {
    if (value === null || value === undefined) {
      return wrong(
        `${what}: \`in\` is empty: the agent whose copy it names failed; look at its answer first`,
      );
    }
    const name =
      typeof value === 'object' ? (value as { copy?: unknown }).copy : (value as unknown);
    return typeof name === 'string' && name !== ''
      ? name
      : wrong(`${what}: \`in\` takes what an agent with copy: true gave`);
  };

  const ask = (call: Record<string, unknown>, after?: string): Promise<unknown> => {
    // Its heading is only for whoever watches; a label is part of what it is known by.
    const known = Object.fromEntries(Object.entries(call).filter(([key]) => key !== 'group'));
    const hash = createHash('sha256')
      .update(JSON.stringify(canonical(after === undefined ? known : { ...known, after })))
      .digest('hex')
      .slice(0, 16);
    const time = (times.get(hash) ?? 0) + 1;
    times.set(hash, time);
    const id = `${hash}:${time}`;
    let promise: Promise<unknown>;
    if (early.has(id)) {
      const value = early.get(id);
      early.delete(id);
      promise = Promise.resolve(value);
    } else {
      promise = new Promise((resolve) => {
        open.set(id, { resolve, call: { id, ...call } });
      });
    }
    callOf.set(promise, { id });
    return promise;
  };
  const heading = (): Record<string, unknown> => (group === undefined ? {} : { group });

  const agentOptions = (
    what: string,
    options: Record<string, unknown>,
  ): Record<string, unknown> => {
    const { in: where, ...rest } = options;
    const copy = 'in' in options ? copyOf(what, where) : undefined;
    if (copy !== undefined && rest.copy === true) wrong(`${what}: give copy or in, not both`);
    const shape =
      rest.gives === undefined ? undefined : shapeProblem(rest.gives, `${what}'s gives`);
    if (shape !== undefined) wrong(shape);
    return { ...rest, ...(copy === undefined ? {} : { in: copy }) };
  };

  const api = {
    agent(text: unknown, given?: unknown): Promise<unknown> {
      const job = checkText('agent', text);
      const options = agentOptions('agent', checkOptions('agent', given));
      // A conflict that merge left: whoever works there is told what it is.
      const how = (given as { in?: { how?: unknown } } | undefined)?.in?.how;
      const conflict = Array.isArray(how)
        ? `\n\nA merge left conflicts in this folder:\n${how.map((one) => `- ${String(one)}`).join('\n')}`
        : '';
      if (typeof options.who !== 'string' || options.who.trim() === '') {
        wrong("agent needs who: a person, a process or a model, e.g. { who: 'claude-code/haiku' }");
      }
      // A built-in review reads the flow's change and gives pass or fail with its findings.
      if (options.review !== undefined && options.gives !== undefined) {
        wrong("agent with review: 'built-in' gives { pass, findings } by itself: leave gives out");
      }
      const review =
        options.review === undefined
          ? {}
          : { gives: REVIEW_SHAPE, changes: true, tools: 'read', label: options.label ?? 'review' };
      return ask({
        kind: 'agent',
        label: 'agent',
        ...options,
        ...review,
        text: job + conflict,
        ...heading(),
      });
    },
    open(who: unknown, given?: unknown): { say: (text: unknown) => Promise<unknown> } {
      const name = checkText('open', who);
      const options = agentOptions('open', checkOptions('open', given));
      const hash = createHash('sha256')
        .update(JSON.stringify(canonical({ name, options })))
        .digest('hex')
        .slice(0, 16);
      const key = `open:${hash}`;
      const time = (times.get(key) ?? 0) + 1;
      times.set(key, time);
      let last: Promise<unknown> = Promise.resolve();
      let turn = 0;
      /** The turn before: with another one there, this one is another call too. */
      let before: string | undefined;
      return {
        // One turn at a time: the next one waits for the answer to the one before.
        say(text: unknown): Promise<unknown> {
          const said = checkText('say', text);
          const said_group = heading();
          turn += 1;
          const number = turn;
          const mine: { id?: string; off?: boolean } = {};
          last = last.then(() => {
            // Another one was first before its turn came.
            if (mine.off === true) return null;
            const asked = ask(
              {
                kind: 'say',
                label: 'say',
                ...options,
                who: name,
                talk: `${hash}:${time}`,
                turn: number,
                text: said,
                ...said_group,
              },
              before,
            );
            mine.id = callOf.get(asked)!.id!;
            before = mine.id;
            return asked;
          });
          callOf.set(last, mine);
          return last;
        },
      };
    },
    cmd(command: unknown, given?: unknown): Promise<unknown> {
      const text = checkText('cmd', command);
      const options = agentOptions('cmd', checkOptions('cmd', given));
      return ask({ kind: 'cmd', label: 'cmd', ...options, text, ...heading() });
    },
    ask(question: unknown, given?: unknown): Promise<unknown> {
      const text = checkText('ask', question);
      const options = checkOptions('ask', given);
      const { answers, after, then } = options;
      if (
        answers !== undefined &&
        !(
          Array.isArray(answers) &&
          answers.length > 0 &&
          answers.every((a) => typeof a === 'string')
        )
      ) {
        wrong("ask's answers are a list of texts, e.g. { answers: ['yes', 'no'] }");
      }
      if ((after === undefined) !== (then === undefined)) {
        wrong('ask takes after and then together: how long to wait, and the answer to go on with');
      }
      if (after !== undefined && !/^\d+(\.\d+)?\s*[smhd]$/i.test(String(after))) {
        wrong(`ask's after is a time like '30m' or '2h', not "${String(after)}"`);
      }
      if (then !== undefined && Array.isArray(answers) && !answers.includes(then)) {
        wrong(`ask's then is one of its answers: ${answers.join(', ')}`);
      }
      return ask({ kind: 'ask', label: 'ask', ...options, text, ...heading() });
    },
    wait(time: unknown, given?: unknown): Promise<unknown> {
      const text = typeof time === 'string' ? time.trim() : '';
      const match = /^(\d+(?:\.\d+)?)\s*([smhd])$/i.exec(text);
      const days: Record<string, number> = { s: 1 / 86_400, m: 1 / 1440, h: 1 / 24, d: 1 };
      if (match === null) {
        wrong(`wait takes a time like '30s', '20m', '2h' or '1d', not ${JSON.stringify(time)}`);
      } else if (Number(match[1]) * days[match[2]!.toLowerCase()]! > 366) {
        wrong(`wait takes a year at most, not "${text}"`);
      }
      const options = checkOptions('wait', given);
      return ask({ kind: 'wait', label: 'wait', ...options, text, ...heading() });
    },
    part(name: unknown, inputs?: unknown, given?: unknown): Promise<unknown> {
      const text = checkText('part', name);
      const options = agentOptions('part', checkOptions('part', given));
      const values: Record<string, string> = {};
      if (typeof inputs === 'string') values.input = inputs;
      else if (typeof inputs === 'object' && inputs !== null) {
        for (const [key, one] of Object.entries(inputs)) {
          if (one === undefined || one === null) continue;
          values[key] = typeof one === 'string' ? one : JSON.stringify(one, null, 2);
        }
      } else if (inputs !== undefined && inputs !== null) {
        wrong("part's inputs are a text or an object, e.g. { built: summary }");
      }
      return ask({
        kind: 'part',
        label: text.split('/').at(-1),
        ...options,
        text,
        inputs: values,
        ...heading(),
      });
    },
    merge(list: unknown, given?: unknown): Promise<unknown> {
      if (!Array.isArray(list)) wrong('merge takes a list of what agents with copy: true gave');
      const options = checkOptions('merge', given);
      const copies = (list as unknown[])
        // One that failed or changed nothing has no copy to join.
        .filter(
          (one) => one !== null && one !== undefined && (one as { copy?: unknown }).copy !== null,
        )
        .map((one) => copyOf('merge', one)!);
      if (copies.length === 0) {
        const none = Promise.resolve(inside({ merged: [], conflicts: [], files: [] }));
        callOf.set(none, {});
        return none;
      }
      return ask({
        kind: 'merge',
        label: 'merge',
        ...options,
        text: `join ${copies.join(', ')}`,
        copies,
        ...heading(),
      });
    },
    all(list: unknown): Promise<unknown> {
      if (!Array.isArray(list)) wrong('all takes a list, e.g. all(items.map((one) => agent(…)))');
      return Promise.all(list as unknown[]);
    },
    async first(list: unknown): Promise<unknown> {
      if (!Array.isArray(list) || list.length === 0) wrong('first takes a list of calls');
      const calls = list as unknown[];
      const known = calls.map((one) =>
        typeof one === 'object' && one !== null ? callOf.get(one) : undefined,
      );
      if (known.some((one) => one === undefined)) {
        wrong('first takes the calls themselves, e.g. first([agent(…), agent(…)])');
      }
      // The first that gives something; `null` when none does.
      const value = await new Promise((resolve) => {
        let left = calls.length;
        for (const one of calls as Promise<unknown>[]) {
          void one.then((got) => {
            left -= 1;
            if (got !== null || left === 0) resolve(got);
          });
        }
      });
      for (const one of known) {
        one!.off = true;
        const waits = one!.id === undefined ? undefined : open.get(one!.id);
        if (waits === undefined) continue;
        open.delete(one!.id!);
        dropped.add(one!.id!);
        // Whoever else waits for it, e.g. the next turn of its talk, goes on with nothing.
        waits.resolve(null);
      }
      return value;
    },
    group(name: unknown): void {
      group = name === undefined || name === null ? undefined : String(name).slice(0, 80);
    },
    log(...what: unknown[]): void {
      logs.push(what.map((one) => (typeof one === 'string' ? one : JSON.stringify(one))).join(' '));
    },
  };
  // The functions are given one by one, so the script's world holds nothing else of ours.
  const world = context as Record<string, unknown>;
  for (const [name, fn] of Object.entries(api)) world[name] = fn;
  world.input = data.input;
  world.before = inside(data.before);
  world.parts = inside(data.parts);
  vm.runInContext(
    `Date.now = () => { throw new Error('a flow script has no clock; use cmd') };
     { const Real = Date; globalThis.Date = new Proxy(Real, {
         construct(target, args) { if (args.length === 0) Real.now(); return new target(...args); },
         apply() { return Real.now(); } }); }
     Math.random = () => { throw new Error('a flow script has no random numbers') };`,
    context,
  );

  const failed = (error: unknown): void => {
    ended ??= { state: 'failed', why: reasonOf(error, data.file) };
  };
  process.on('unhandledRejection', failed);
  try {
    const run = vm.runInContext(`(async () => {${data.source}\n})()`, context, {
      filename: data.file,
      timeout: 5000,
    }) as Promise<unknown>;
    run.then((value) => {
      ended ??= { state: 'done', value };
    }, failed);
  } catch (error) {
    failed(error);
  }
  await tick();
  for (const { id, value } of data.finished) {
    if (ended !== undefined) break;
    const one = open.get(id);
    if (one === undefined) {
      if (!dropped.has(id)) early.set(id, inside(value));
    } else {
      open.delete(id);
      one.resolve(inside(value));
    }
    await tick();
  }
  process.off('unhandledRejection', failed);

  const calls = [...open.values()].map((one) => one.call);
  const out = { calls, dropped: [...dropped], logs, unused: [...early.keys()] };
  const done = ended as { state: 'done' | 'failed'; value?: unknown; why?: string } | undefined;
  if (done?.state === 'failed') return { state: 'failed', why: done.why!, ...out };
  if (done?.state === 'done') {
    if (calls.length > 0) {
      const names = calls.map((one) => String(one.label)).join(', ');
      return {
        state: 'failed',
        why: `the script ended while ${calls.length === 1 ? 'a call nobody waits for is' : `${calls.length} calls nobody waits for are`} still at work (${names}); await each, or all of them with all([…])`,
        ...out,
      };
    }
    return { state: 'done', value: done.value === undefined ? null : done.value, ...out };
  }
  if (calls.length === 0) {
    return {
      state: 'failed',
      why: 'the script waits for something that never comes: no call is at work',
      ...out,
    };
  }
  return { state: 'waiting', ...out };
}

/** An error in words, with the script's line. */
function reasonOf(error: unknown, file: string): string {
  const { message, stack } = (error ?? {}) as { message?: unknown; stack?: unknown };
  const what = typeof message === 'string' && message !== '' ? message : String(error);
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`${escaped}:(\\d+)`).exec(typeof stack === 'string' ? stack : '');
  return line === null ? what : `${what} (${file}, line ${line[1]})`;
}

/** The program: one replay, from stdin to stdout. */
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ReplayInput;
  const out = await replay(data);
  let text: string;
  try {
    text = JSON.stringify(out);
  } catch (error) {
    text = JSON.stringify({
      state: 'failed',
      why: `what the script returned can't be written down: ${String(error)}`,
      calls: [],
      dropped: [],
      logs: [],
      unused: [],
    } satisfies ReplayOutput);
  }
  process.stdout.write(text, () => process.exit(0));
}

if (process.argv[2] === 'replay') await main();
