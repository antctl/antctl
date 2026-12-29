// Your yes, no and undo to a suggestion. A yes looks again first, changes only the keys it is
// about and is recorded with each key's value before and after; undo puts those back while the
// values are still the ones it wrote.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ToolReport } from '../adapters/detect.js';
import { coreCaller } from '../cli/caller.js';
import { RefusedError, UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import { laneAdditions, stateChanges, withAdditions } from '../lanes/apply.js';
import { LANES_FILE, laneText, parseLanes, poolText, readLanes } from '../lanes/lanes-file.js';
import { withToolPauses } from '../lanes/upkeep.js';
import { CHECKUP_EVENTS } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import { sameValue, setKey, valueAt } from './edit.js';
import type { Suggestion } from './find.js';
import { answers, readState, visible, type Answered, type Change } from './kept.js';
import { checkText, refresh, type CheckupDeps } from './run.js';

const at = (home: string, file: string): string => path.join(home, ...file.split('/'));

async function record(deps: CheckupDeps, body: Omit<Answered, 'at'>): Promise<void> {
  await deps.ledger.append({ type: CHECKUP_EVENTS.answered, body: { ...body } });
}

/** The suggestions that hold now among those listed or newly found. */
export async function listNow(deps: CheckupDeps): Promise<Suggestion[]> {
  const list = await refresh(deps, await readState(deps.ledger), true);
  return visible(list, await answers(deps.ledger), deps.settings.checkup.jobs);
}

async function find(deps: CheckupDeps, id: string): Promise<Suggestion> {
  const listed = (await readState(deps.ledger)).list.some((one) => one.id === id);
  const found = (await listNow(deps)).find((one) => one.id === id);
  if (found) return found;
  throw new RefusedError(
    listed
      ? `${id} has changed since it was suggested; \`${COMMAND} checkup\` shows what holds now`
      : `there's no suggestion ${id}`,
    { fix: `see them with \`${COMMAND} checkup\`` },
  );
}

async function addModels(deps: CheckupDeps, one: Suggestion): Promise<Answered['added']> {
  const { ledger, home } = deps;
  const { tool, models } = one.add!;
  const facts = (await readState(ledger)).tools[tool];
  if (!facts) throw new RefusedError(`${tool} hasn't been asked for its models`);
  const report = {
    tool,
    label: facts.label,
    status: 'ready',
    models: facts.models.filter((m) => models.includes(m.model)),
    pools: facts.pools,
  } as ToolReport;
  const added: NonNullable<Answered['added']> = { label: facts.label, lanes: {}, pools: {} };
  await writeRecorded(ledger, home, async () => {
    const { file, text } = await readLanes(home);
    const additions = laneAdditions(file, [report]);
    for (const lane of additions.lanes) added.lanes[lane.name] = laneText(lane.name, lane.lane);
    for (const pool of additions.pools) added.pools[pool.name] = poolText(pool.name, pool.pool);
    await writeTextFile(at(home, LANES_FILE), withAdditions(text, additions));
    return [LANES_FILE];
  });
  const { file } = await readLanes(home);
  const changes = stateChanges(file, [report]).filter((c) => c.lane in added.lanes);
  await ledger.as(coreCaller()).setLaneStates(await withToolPauses(ledger, file, changes));
  return added;
}

/** What a flow's step is known by: its id, or without one all it says but its models. */
function stepKey(step: Record<string, unknown>): string {
  if (typeof step.id === 'string') return step.id;
  return JSON.stringify({ ...step, who: undefined, lane: undefined, fallback: undefined });
}

const stepKeys = (text: string, file: string): string[] => {
  const steps = valueAt(text, ['step'], file);
  return Array.isArray(steps) ? steps.map(stepKey) : [];
};

/** Where a change's key is now: its step may have others before it since. Undefined when it is gone. */
function pathNow(text: string, { path: was, step, file }: Change): Change['path'] | undefined {
  if (step === undefined) return was;
  const keys = stepKeys(text, file);
  const index = keys[Number(was[1])] === step ? Number(was[1]) : keys.indexOf(step);
  return index < 0 ? undefined : ['step', index, ...was.slice(2)];
}

/** Makes a suggestion's change; returns the line to say. */
export async function sayYes(deps: CheckupDeps, id: string): Promise<string> {
  const { ledger, home } = deps;
  ledger.onlyYou('checkup yes');
  const one = await find(deps, id);
  if (one.kind === 'unused') {
    return `${one.id} is only a note, there is nothing to say yes to: ${one.why}. \`${COMMAND} checkup no ${one.id}\` hides it.`;
  }
  const base = { id, answer: 'yes' as const, kind: one.kind, sig: one.sig, title: one.title };
  if (one.add) {
    await record(deps, { ...base, added: await addModels(deps, one) });
  } else {
    const changes: Change[] = [];
    await writeRecorded(ledger, home, async () => {
      const lanes = (await readLanes(home)).file;
      const files = [...new Set(one.edits!.map((edit) => edit.file))];
      const written: [string, string][] = [];
      for (const file of files) {
        const before = existsSync(at(home, file)) ? await readTextFile(at(home, file)) : '';
        let text = before;
        for (const edit of one.edits!.filter((e) => e.file === file)) {
          const was = valueAt(text, edit.path, file);
          const step =
            edit.path[0] === 'step' ? stepKeys(text, file)[Number(edit.path[1])] : undefined;
          changes.push({
            file,
            path: edit.path,
            before: was ?? null,
            after: edit.value,
            ...(step === undefined ? {} : { step }),
          });
          text = setKey(text, edit.path, edit.value, file);
        }
        checkText(before, text, file, lanes);
        written.push([file, text]);
      }
      for (const [file, text] of written) await writeTextFile(at(home, file), text);
      return files;
    });
    await record(deps, { ...base, changes });
  }
  await refresh(deps, await readState(ledger), true);
  return `done: ${one.done}. Take it back: ${COMMAND} checkup undo ${id}`;
}

export async function sayNo(deps: CheckupDeps, id: string): Promise<string> {
  deps.ledger.onlyYou('checkup no');
  const one = await find(deps, id);
  await record(deps, { id, answer: 'no', kind: one.kind, sig: one.sig, title: one.title });
  return `kept as it is: ${id}. Not suggested again until something about it changes.`;
}

/** The files of your colony that could name a model. */
async function namingFiles(home: string): Promise<[string, string][]> {
  const { readdirSync } = await import('node:fs');
  const out: string[] = [SETTINGS_FILE];
  const projects = 'team/projects';
  if (existsSync(at(home, projects))) {
    for (const name of readdirSync(at(home, projects))) {
      out.push(`${projects}/${name}/project.toml`);
    }
  }
  for (const [folder, file] of [
    ['persons', 'person.toml'],
    ['processes', 'process.toml'],
  ] as const) {
    if (!existsSync(at(home, folder))) continue;
    for (const name of readdirSync(at(home, folder))) out.push(`${folder}/${name}/${file}`);
  }
  if (existsSync(at(home, 'flows'))) {
    for (const file of readdirSync(at(home, 'flows'))) {
      if (/\.(toml|js)$/.test(file)) out.push(`flows/${file}`);
    }
  }
  const read: [string, string][] = [];
  for (const file of out) {
    if (!existsSync(at(home, file))) continue;
    const text = await readTextFile(at(home, file));
    // Comments name models too, and don't count.
    read.push([file, text.replace(/^\s*(#|\/\/).*$/gm, '')]);
  }
  return read;
}

async function removeModels(deps: CheckupDeps, said: Answered): Promise<void> {
  const { ledger, home } = deps;
  const { lanes, pools } = said.added!;
  const stuck = (why: string): RefusedError =>
    new RefusedError(`can't take it back: ${why}; \`${COMMAND} history ${LANES_FILE}\` shows it`);
  for (const [file, text] of await namingFiles(home)) {
    const named = Object.keys(lanes).find((lane) =>
      ['"', "'", '`'].some((quote) => text.includes(`${quote}${lane}${quote}`)),
    );
    if (named) throw stuck(`${file} names ${named} now`);
  }
  await writeRecorded(ledger, home, async () => {
    let { text } = await readLanes(home);
    const drop = (block: string, what: string): void => {
      const from = text.indexOf(`${block}\n`);
      if (from < 0 || (from > 0 && text[from - 1] !== '\n'))
        throw stuck(`${what} was changed since`);
      let before = text.slice(0, from);
      const after = text.slice(from + block.length + 1);
      // A key or a sub-table written under the block would be left to the table above it.
      const next = after
        .split('\n')
        .find((line) => !/^\s*(#.*)?$/.test(line))
        ?.trim();
      const table = block.slice(0, block.indexOf(']'));
      if (
        next !== undefined &&
        (!next.startsWith('[') || next.replace(/^\[+/, '').startsWith(`${table.slice(1)}.`))
      ) {
        throw stuck(`${what} was changed since`);
      }
      // The tool's heading goes with its last model under it.
      const heading = `# ${said.added!.label}\n`;
      if (before.endsWith(heading) && !after.startsWith('[')) {
        before = before.slice(0, -heading.length);
      }
      text = before.endsWith('\n\n') ? before + after.replace(/^\n/, '') : before + after;
    };
    for (const [name, block] of Object.entries(lanes)) drop(block, name);
    const left = parseLanes(text);
    for (const [name, block] of Object.entries(pools)) {
      if (!Object.values(left.lanes).some((lane) => lane.pool === name)) drop(block, name);
    }
    parseLanes(text);
    await writeTextFile(at(home, LANES_FILE), `${text.trimEnd()}\n`);
    return [LANES_FILE];
  });
  await ledger
    .as(coreCaller())
    .setLaneStates(Object.keys(lanes).map((lane) => ({ lane, installed: false })));
}

export async function takeBack(deps: CheckupDeps, id: string): Promise<string> {
  const { ledger, home } = deps;
  ledger.onlyYou('checkup undo');
  const said = (await answers(ledger)).get(id);
  if (said?.answer !== 'yes') {
    throw new UsageError(`there's no yes to take back for ${id}`, {
      fix: `\`${COMMAND} checkup --answered\` lists your answers`,
    });
  }
  if (said.added) await removeModels(deps, said);
  else {
    await writeRecorded(ledger, home, async () => {
      const changes = said.changes!;
      const files = [...new Set(changes.map((c) => c.file))];
      const written: [string, string][] = [];
      for (const file of files) {
        let text = await readTextFile(at(home, file));
        for (const change of changes.filter((c) => c.file === file).reverse()) {
          const place = pathNow(text, change);
          if (place === undefined || !sameValue(valueAt(text, place, file), change.after)) {
            throw new RefusedError(
              `can't take it back: ${change.path.join('.')} in ${file} was changed since; \`${COMMAND} history ${file}\` shows it`,
            );
          }
          text = setKey(text, place, change.before ?? undefined, file);
        }
        written.push([file, text]);
      }
      // All or nothing.
      for (const [file, text] of written) await writeTextFile(at(home, file), text);
      return files;
    });
  }
  await record(deps, { id, answer: 'undone', kind: said.kind, sig: said.sig, title: said.title });
  await refresh(deps, await readState(ledger), true);
  return `taken back: ${said.title.replace(/\?$/, '')}`;
}
