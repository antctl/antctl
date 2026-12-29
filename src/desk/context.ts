// The main session's start-up context (FR-14.01, ADR-0023 point 4; P11 point 0.1), built by code
// with no model call: that it acts as you, the commands (one line each, from their definitions),
// the abilities' short index with the cheap-work rule, the examples index, the lanes with their
// states, tiers and pools, the space's persons (P17), and "since you last looked". `antctl here`
// prints it for the outside session that asks (P38 point 5).
import { CHEAP_WORK_RULE, FLOWS_LINE, indexEntries, indexText } from '../abilities/index.js';
import { loadAgents } from '../agents/load.js';
import { readLanes } from '../lanes/lanes-file.js';
import { partLine, partsFor } from '../flows/script/parts.js';
import { projectOfFolder } from '../sync/proposals.js';
import type { Ledger } from '../ledger/ledger.js';
import type { Visible } from '../ledger/visible.js';
import type { PartsLoader } from '../mods/loader.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { examplesIndex, examplesText, EXAMPLES_DIR } from '../example/index.js';
import { sinceText, sinceYouLooked, type Since } from './since.js';
import { folderWithin } from '../files/folders.js';

/** A command as its definition names it. */
export interface CommandLine {
  name: string;
  summary: string;
  subcommands?: readonly CommandLine[] | undefined;
}

export interface DeskContextInput {
  ledger: Ledger;
  home: string;
  loader: PartsLoader;
  commands: readonly CommandLine[];
  visible: Visible;
  /** The app's examples folder by default. */
  examplesDir?: string | undefined;
  /** The main session's space: only its project's persons and the everywhere ones are listed. */
  space?: string | undefined;
}

/** What the main session is, first. */
export function actsAsYou(): string {
  return [
    `# ${PRODUCT_NAME}: your session`,
    '',
    `You are an agent session of ${PRODUCT_NAME}, one of the sessions open in this project. You act as the user: your \`${COMMAND}\` calls are recorded as theirs (\`local\`), and you may run every command but \`report\`, which belongs to a run. Change a limit (\`${COMMAND} limit set|remove\`) only when the user asked for that in their own words, and say what you changed; it is recorded as theirs, given through this session, and needs no typed code. Never change one on your own to get past a refusal: ask the user first. \`allowed_vendors\` and \`can_create_mods\` are the exception: they still need the user's typed code in their own terminal, so ask them to run that themselves.`,
    `Turn the user's requests into persons, processes, fleets and goals with \`${COMMAND}\` commands. Read an ability's or an example's full text only when you're about to use it.`,
    `To turn a request into a flow or a whole fleet, read \`${COMMAND} guide\` first.`,
    FLOWS_LINE,
    `Work as you normally would: do what the user asks yourself, and use your own tool's subagents or helpers whenever they help or the user asks for them. Several sessions and agents may work in this folder at once.`,
    `Hand a job to ${PRODUCT_NAME}'s fleet when the user asks for that, for one of its persons, or for another model or agent tool: \`${COMMAND} assign --bare --lane <a ready lane> --task "<what to do>" --done-when "<how to tell it's done>"\`, or \`${COMMAND} assign <person> --task "…"\`. With no \`--goal\` it gets a one-off goal in this folder's project. Use a strong model only when the user names it.`,
    `When the user wants a fleet job's answer here, follow it with \`${COMMAND} wait <task> --json\`; then say in a few plain words what it did, where its result is (each output's full path, branch or link) and how many tokens it used.`,
  ].join('\n');
}

/** The commands, one line each. */
export function commandsText(commands: readonly CommandLine[]): string {
  const lines = commands.map((command) => {
    const subs = command.subcommands?.map((sub) => sub.name) ?? [];
    return `- \`${COMMAND} ${command.name}\`${subs.length > 0 ? ` (${subs.join(', ')})` : ''}: ${command.summary}`;
  });
  return [
    '## Commands',
    '',
    `Each one's options: \`${COMMAND} <command> --help\`.`,
    '',
    ...lines,
  ].join('\n');
}

/** The ready lanes with their tiers and pools; the others in one line, as not in use (FR-08.08). */
export async function lanesText(ledger: Ledger, home: string): Promise<string> {
  const { file } = await readLanes(home);
  const states = await ledger.laneStates();
  const pools = await ledger.poolStates();
  const ready: string[] = [];
  const unused: string[] = [];
  for (const [name, lane] of Object.entries(file.lanes)) {
    const state = states.get(name);
    const shown =
      state && !(state.state === 'disabled' && state.installed === null)
        ? state.state
        : 'unchecked';
    if (shown !== 'ready') {
      unused.push(`${name} (${shown})`);
      continue;
    }
    const pool = pools.get(lane.pool);
    const quota =
      pool?.state === 'out'
        ? `out${pool.until ? ` until ${pool.until}` : ''}`
        : (pool?.state ?? 'ready');
    ready.push(
      `- ${name}: ${shown}, tier ${lane.tier}, vendor ${lane.vendor}, pool ${lane.pool} (${quota})`,
    );
  }
  const total = ready.length + unused.length;
  return [
    '## Lanes',
    '',
    total === 0
      ? 'No lanes in lanes.toml.'
      : ready.length === 0
        ? 'No lane is ready.'
        : 'Each ready lane: its state, tier, vendor and pool.',
    ...(ready.length === 0 ? [] : ['', ...ready]),
    ...(unused.length === 0 ? [] : ['', `Not in use: ${unused.join(', ')}`]),
  ].join('\n');
}

/**
 * The persons this space sees (DESIGN A2 "A person belongs to its project", A10 "This folder
 * first"): those of the space's projects (the one whose folder is the space or holds it, and those
 * in folders inside it) and those that work everywhere; with no space, every person.
 */
export async function personsText(input: DeskContextInput): Promise<string> {
  const { file: lanes } = await readLanes(input.home);
  const all = await input.ledger.projects();
  const agents = await loadAgents({
    home: input.home,
    lanes,
    registry: await input.ledger.agents(),
    projects: new Set(all.map((project) => project.name)),
    loader: input.loader,
  });
  const space = input.space;
  const around = space === undefined ? undefined : projectOfFolder(all, space);
  const inside =
    space === undefined
      ? []
      : all
          .filter(
            (one) => one.path !== null && one.name !== around && folderWithin(one.path, space),
          )
          .map((one) => one.name);
  const projects = [...(around === undefined ? [] : [around]), ...inside];
  const shown = agents.filter(
    (info) =>
      info.kind === 'person' &&
      info.state !== 'retired' &&
      (space === undefined ||
        info.everywhere === true ||
        (info.projects ?? []).some((one) => projects.includes(one))),
  );
  const named = `${projects.length === 1 ? 'project' : 'projects'} ${projects.join(', ')}`;
  const lines = shown.map((info) => {
    const where = info.everywhere ? 'every project' : `project ${(info.projects ?? []).join(', ')}`;
    const lane = info.person ? `, lane ${info.person.default_lane}` : '';
    return `- ${info.name}: ${where}${lane}${info.state === 'invalid' ? ' (invalid)' : ''}`;
  });
  const here =
    input.space === undefined
      ? 'Every person.'
      : projects.length === 0
        ? 'This folder is no project and holds none, so only the persons that work everywhere are listed.'
        : `The persons of ${named} (this folder's, and those in folders inside it) and those that work everywhere; persons of other projects aren't listed. When the user asks about "this folder" or "here", they mean ${named}: narrow what you read to ${projects.length === 1 ? 'it' : 'them'} (e.g. \`${COMMAND} status --project ${projects[0]}\`) and leave other folders' work out unless asked.`;
  return ['## Persons', '', here, ...(lines.length === 0 ? ['', 'None.'] : ['', ...lines])].join(
    '\n',
  );
}

/**
 * The whole context, its parts in order (P11 point 0.1), and the summary in it. The summary is read
 * last, so what loading the parts recorded is in it and the cursor moves past it.
 */
export async function deskContext(
  input: DeskContextInput,
): Promise<{ text: string; since: Since }> {
  const abilities = await input.loader.effective('ability');
  const index = indexText(indexEntries(abilities));
  const lanes = await lanesText(input.ledger, input.home);
  const since = await sinceYouLooked(input.ledger, input.visible);
  const persons = await personsText(input);
  const project =
    input.space === undefined
      ? undefined
      : projectOfFolder(await input.ledger.projects(), input.space);
  const ready = partsFor(input.home, project ?? null);
  const parts = [
    actsAsYou(),
    commandsText(input.commands),
    index || ['## Abilities', '', ...CHEAP_WORK_RULE, '', 'No abilities are loaded.'].join('\n'),
    examplesText(examplesIndex(input.examplesDir ?? EXAMPLES_DIR)),
    lanes,
    persons,
    ...(ready.length === 0
      ? []
      : [
          [
            '## Ready ways of working',
            '',
            'Whether a job needs one is yours to judge.',
            '',
            ...ready.map(partLine),
          ].join('\n'),
        ]),
    sinceText(since, input.visible),
  ];
  return { text: `${parts.join('\n\n')}\n`, since };
}
