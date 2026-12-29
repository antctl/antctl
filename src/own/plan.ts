// What one run gets of your setup: from its `own_setup`, its tool's places and its tool level.
// Skills are listed by antctl to every tool, unless the run's own tool loads them by itself. Every
// other kind belongs to the tool it is set up for. What a run goes without is said, never dropped in
// silence.
import { PRODUCT_NAME } from '../name.js';
import { readFileSync } from 'node:fs';
import type { OwnPlaces, OwnRun, ToolLevel } from '../adapters/contract.js';
import { repoInstructionFiles } from '../context/build.js';
import { findOwn, isAccount, type Found, type Kind, type Where } from './find.js';
import { ACCOUNTS, isMinus, ownSetupSaying, type OwnSetup } from './setting.js';

/** Whether `all` brings your online accounts; else only naming `accounts`, or one, does. */
export const ACCOUNTS_IN_ALL = false;

export interface OwnToolPlaces {
  /** The adapter's name, e.g. `claude-code`, and the tool's, e.g. `Claude Code`. */
  adapter: string;
  title: string;
  places: OwnPlaces | undefined;
}

export interface OwnInput {
  setting: OwnSetup;
  /** Every loaded adapter's places, the run's own among them. */
  tools: readonly OwnToolPlaces[];
  /** The run's adapter. */
  adapter: string;
  /** The run's tool level. */
  level: ToolLevel;
  where: Where;
  /** The repo instruction file names every adapter declares. */
  instructionFiles: readonly string[];
  /** Tool servers that would open a browser to log in: left out, as nobody watches the run. */
  asks?: readonly string[];
  /** Why the project's own items may not reach this run's company, if they may not. */
  projectHidden?: string | undefined;
}

export interface OwnPlan {
  setting: OwnSetup;
  /** What the adapter turns into flags and files; none when the tool gets nothing of yours. */
  run?: OwnRun;
  /** The skills antctl lists in the start-up context. */
  skills: Found[];
  /** Instruction file names the tool loads by itself from the repo, so antctl doesn't. */
  toolReads: string[];
  /** One line for the job's page: what it got. */
  line: string;
  /** What was asked for and it goes without, a sentence each. */
  without: string[];
  /** What was to be left out and loads anyway, since the tool can't leave it out. */
  stays: string[];
  /** What the run's tool loads by itself. */
  native: Found[];
  /** The tool loads something of yours by itself. */
  loaded: boolean;
  /** It can reach things outside the machine through your servers or accounts. */
  outside: boolean;
  /** Your variables that your own tool servers name, beside the ones every run gets. */
  variables?: Record<string, string>;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const accountName = (name: string): string => name.replace(/^claude\.ai /i, '');

const PLURAL: Record<Kind, string> = {
  skill: 'skills',
  subagent: 'subagents',
  command: 'commands',
  server: 'tool servers',
  hook: 'hooks',
  plugin: 'plug-ins',
  instructions: 'instruction files',
};

/** `2 skills, 1 hook`, or empty. */
export function counted(found: readonly Found[]): string {
  return (Object.keys(PLURAL) as Kind[])
    .flatMap((kind) => {
      const n = found.filter((one) => one.kind === kind).length;
      return n === 0 ? [] : [`${n} ${n === 1 ? PLURAL[kind].slice(0, -1) : PLURAL[kind]}`];
    })
    .join(', ');
}

/** One of each name, the project's before yours. */
function once(skills: readonly Found[]): Found[] {
  const out = new Map<string, Found>();
  for (const one of [...skills].sort((a, b) =>
    a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1,
  )) {
    if (!out.has(one.name.toLowerCase())) out.set(one.name.toLowerCase(), one);
  }
  return [...out.values()];
}

/** Secret values of a server's settings, moved into variables so no file of the run holds them. */
function hidden(
  config: Record<string, unknown>,
  env: Record<string, string>,
): Record<string, unknown> {
  const out = { ...config };
  for (const key of ['env', 'headers']) {
    const table = config[key];
    if (typeof table !== 'object' || table === null) continue;
    out[key] = Object.fromEntries(
      Object.entries(table as Record<string, unknown>).map(([name, value]) => {
        if (typeof value !== 'string' || value.includes('${')) return [name, value];
        const variable = `OWN_SETUP_${Object.keys(env).length + 1}`;
        env[variable] = value;
        return [name, `\${${variable}}`];
      }),
    );
  }
  return out;
}

const holdsSecret = (config: Record<string, unknown>): boolean =>
  ['env', 'headers'].some((key) => Object.keys((config[key] as object) ?? {}).length > 0);

export function planOwn(input: OwnInput): OwnPlan {
  const { setting, where } = input;
  const mine = input.tools.find((one) => one.adapter === input.adapter);
  const title = mine?.title ?? input.adapter;
  const places = mine?.places;
  const plan: OwnPlan = {
    setting,
    skills: [],
    toolReads: [],
    line: `own setup ${ownSetupSaying(setting)}`,
    without: [],
    stays: [],
    native: [],
    loaded: false,
    outside: false,
  };
  if (setting === 'none') return plan;

  const all = findOwn(
    new Map(input.tools.flatMap((one) => (one.places ? [[one.adapter, one.places]] : []))),
    where,
  ).filter((one) => input.projectHidden === undefined || one.scope !== 'project');
  if (input.projectHidden !== undefined) plan.without.push(input.projectHidden);

  const listed = Array.isArray(setting) ? setting : [];
  const minus = listed.filter(isMinus).map((one) => one.slice(1));
  const kept = listed.filter((one) => !isMinus(one));
  const level: 'all' | 'project' | 'skills' | 'named' = !Array.isArray(setting)
    ? (setting as 'all' | 'project' | 'skills')
    : kept.includes('all')
      ? 'all'
      : kept.includes('project')
        ? 'project'
        : minus.length === 0
          ? 'named'
          : kept.length === 0
            ? 'all'
            : kept.includes('skills')
              ? 'skills'
              : 'named';
  const names = kept.filter(
    (one) => one !== 'all' && one !== 'project' && !(level === 'skills' && one === 'skills'),
  );

  // What is to be left out. A plug-in's skills go with it.
  const called = (one: Found, name: string): boolean =>
    same(isAccount(one) ? accountName(one.name) : one.name, accountName(name));
  const outPlugins = all.filter(
    (one) => one.kind === 'plugin' && minus.some((name) => called(one, name)),
  );
  const inPlugin = (one: Found, plugin: Found): boolean =>
    plugin.dir !== undefined && one.path.startsWith(plugin.dir);
  const asks = input.asks ?? [];
  const isOut = (one: Found): boolean =>
    (one.kind === 'server' && asks.includes(one.name)) ||
    (one.kind === 'hook'
      ? minus.some((name) => same(name, 'hooks'))
      : one.kind !== 'instructions' &&
        (minus.some((name) => called(one, name)) ||
          outPlugins.some((plugin) => inPlugin(one, plugin))));
  for (const name of minus) {
    if (same(name, 'hooks') || same(name, ACCOUNTS)) continue;
    if (!all.some((one) => one.kind !== 'hook' && called(one, name))) {
      plan.without.push(
        `-${name}: nothing is set up by that name, so there is nothing to leave out`,
      );
    }
  }
  const inLevel = (one: Found): boolean =>
    level === 'all' || level === 'skills' || (level === 'project' && one.scope === 'project');
  const full = input.level === 'full';

  const skills = all.filter((one) => one.kind === 'skill' && inLevel(one) && !isOut(one));
  const picked: Found[] = [];
  let accounts = ACCOUNTS_IN_ALL && level === 'all';
  const namedAccounts: string[] = [];
  for (const name of names) {
    if (same(name, ACCOUNTS)) {
      accounts = true;
      continue;
    }
    const matches = all.filter((one) =>
      isAccount(one)
        ? same(accountName(one.name), accountName(name))
        : one.kind !== 'hook' && one.kind !== 'instructions' && same(one.name, name),
    );
    if (matches.length === 0) {
      plan.without.push(`${name}: nothing is set up by that name, so this job goes without it`);
      continue;
    }
    const skill = matches.filter((one) => one.kind === 'skill');
    if (skill.length > 0) {
      skills.push(...skill);
      continue;
    }
    const here = matches.filter(
      (one) => one.tool === input.adapter && places?.named.includes(one.kind) === true,
    );
    if (here.length === 0) {
      const elsewhere = input.tools.find((one) => one.adapter === matches[0]!.tool);
      plan.without.push(
        matches.some((one) => one.tool === input.adapter)
          ? `${name}: ${title} can't be given one of its ${PLURAL[matches[0]!.kind]} by name, so this job goes without it`
          : `${name} is set up for ${elsewhere?.title ?? matches[0]!.tool}; this job runs on ${title} and goes without it`,
      );
      continue;
    }
    if (isAccount(here[0]!)) namedAccounts.push(here[0]!.name);
    else picked.push(here[0]!);
  }

  // What of the tool's own loads: nothing when the tool says nothing, or when below `full` it
  // couldn't keep yours from widening what the run may do.
  const loads = places !== undefined && level !== 'skills' && (full || places.belowFull.length > 0);
  if (places === undefined && level !== 'skills') {
    plan.without.push(
      `${title}'s adapter doesn't say where its setup is, so this job gets your skills only`,
    );
  } else if (places !== undefined && level !== 'skills' && !full) {
    const projects =
      places.projectNeedsFull === true && level !== 'named'
        ? ", and so are the project's settings, subagents and commands"
        : '';
    plan.without.push(
      places.belowFull.length > 0
        ? `its tool level is ${input.level}, so your tool servers and hooks are left out${projects}`
        : `its tool level is ${input.level}, so on ${title} it gets your skills only`,
    );
  }

  const kinds =
    loads && places
      ? (level === 'named' ? places.named : places.loads[level as 'all' | 'project']).filter(
          (kind) => full || places.belowFull.includes(kind),
        )
      : [];
  if (minus.some((name) => same(name, ACCOUNTS))) accounts = false;
  const ofTool = all.filter((one) => one.tool === input.adapter);
  const anyAccount = accounts || namedAccounts.length > 0;
  let native = ofTool.filter((one) => {
    if (level === 'named') return picked.includes(one);
    if (!inLevel(one) || !kinds.includes(one.kind) || isAccount(one)) return false;
    if (!full && places!.projectNeedsFull === true && one.scope === 'project') return false;
    if (one.kind === 'skill') {
      const only = level === 'project' ? places!.projectSkills : undefined;
      const at = one.path.replaceAll('\\', '/');
      if (only !== undefined && !only.some((folder) => at.includes(`/${folder}/`))) return false;
      return !one.elsewhere && (full || places!.skillsNeedFull !== true);
    }
    return true;
  });
  // What of the tool's own is left out: it can leave a kind out, or it loads and that is said.
  const leaves = places?.leaves ?? [];
  const inAPlugin = (one: Found): boolean =>
    one.kind === 'skill' &&
    native.some((plugin) => plugin.kind === 'plugin' && !isOut(plugin) && inPlugin(one, plugin));
  const asked = native.filter(isOut);
  const stays = asked.filter((one) => !leaves.includes(one.kind) || inAPlugin(one));
  for (const one of stays) {
    plan.stays.push(
      one.kind === 'hook'
        ? `hooks: ${title} can't leave them out, so they load anyway`
        : `${one.name}: ${title} can't leave one of its ${PLURAL[one.kind]} out, so it loads anyway`,
    );
  }
  native = native.filter((one) => !isOut(one) || stays.includes(one));
  for (const one of asked) {
    if (one.kind !== 'server' || !asks.includes(one.name) || stays.includes(one)) continue;
    plan.without.push(
      `${one.name}: it needs a login and would open a browser, so this job goes without it; log in once in your own ${title} session and the next job has it`,
    );
  }
  // A tool that can't turn one skill off loads none, and antctl lists the others itself.
  const listsSkills = places?.leavesByListing === true && asked.some((one) => one.kind === 'skill');
  if (listsSkills) native = native.filter((one) => one.kind !== 'skill');

  const loadedSkills = new Set(
    level === 'named'
      ? []
      : native.filter((one) => one.kind === 'skill').map((one) => one.name.toLowerCase()),
  );
  plan.skills = once(skills).filter((one) => !loadedSkills.has(one.name.toLowerCase()));

  if (loads && places && (level !== 'named' || picked.length > 0 || anyAccount)) {
    const env: Record<string, string> = {};
    const servers = ofTool.filter((one) => one.kind === 'server' && !isAccount(one));
    const outOf = (kind: Kind): string[] =>
      leaves.includes(kind)
        ? [...new Set(ofTool.filter((one) => one.kind === kind && isOut(one)).map((o) => o.name))]
        : [];
    const run: OwnRun = {
      level: level as 'all' | 'project' | 'named',
      full,
      accounts: full && anyAccount,
      off: servers
        .filter((one) => !full || (level === 'named' && !picked.includes(one)) || isOut(one))
        .map((one) => one.name),
      ...(minus.length === 0 && asks.length === 0
        ? {}
        : {
            out: {
              skills: listsSkills ? [] : [...outOf('skill'), ...outOf('command')],
              subagents: outOf('subagent'),
              servers: outOf('server'),
              plugins: leaves.includes('plugin')
                ? outPlugins.flatMap((one) =>
                    one.tool === input.adapter && one.id ? [one.id] : [],
                  )
                : [],
              hooks: leaves.includes('hook') && minus.some((name) => same(name, 'hooks')),
              allSkills: listsSkills,
            },
          }),
      folders: where.repo
        ? [...new Set([where.repo.work, where.repo.root, where.repo.fallbackRoot])].filter(
            (one) => one !== undefined,
          )
        : [],
      hide: [
        ...(where.repo && places.instructionFiles === undefined
          ? repoInstructionFiles(where.repo, input.instructionFiles).map((one) => one.abs)
          : []),
        // Below `all` your instructions stay out, also where the tool finds them by walking up
        // from a folder under your home.
        ...(level === 'all'
          ? []
          : ofTool.filter((one) => one.kind === 'instructions').map((one) => one.path)),
      ],
      serverFiles:
        full && level === 'project'
          ? [...new Set(native.filter((one) => one.kind === 'server').map((one) => one.path))]
          : [],
      servers: [],
      plugins: picked.flatMap((one) =>
        one.kind === 'plugin' && one.dir && !isOut(one) ? [one.dir] : [],
      ),
      files: picked
        .filter((one) => (one.kind === 'subagent' || one.kind === 'command') && !isOut(one))
        .map((one) => ({
          path: `own/${one.kind === 'subagent' ? 'agents' : 'commands'}/${one.name.replace(/[^\w.-]/g, '-')}.md`,
          content: readFileSync(one.path, 'utf8'),
        })),
      instructions: '',
      env,
    };
    if (full) {
      // Named servers are copied for a tool that takes them as a file; a moved home takes its own.
      const copied =
        level === 'named'
          ? picked.filter((one) => one.kind === 'server' && !isOut(one))
          : places.moved === true
            ? // The project's own it reads from the folder it works in.
              native.filter((one) => one.kind === 'server' && one.scope === 'personal')
            : [];
      for (const one of copied) {
        if (places.moved === true && holdsSecret(one.config ?? {})) {
          plan.without.push(
            `${one.name}: its settings hold values ${PRODUCT_NAME} won't copy into the job's folder, so this job goes without it`,
          );
          continue;
        }
        run.servers.push({ name: one.name, config: hidden(one.config ?? {}, env) });
      }
      if (anyAccount) {
        run.off.push(
          ...ofTool
            .filter(
              (one) =>
                isAccount(one) && (isOut(one) || (!accounts && !namedAccounts.includes(one.name))),
            )
            .map((one) => one.name),
        );
      }
    }
    if (places.moved === true) {
      run.instructions = native
        .filter((one) => one.kind === 'instructions')
        .map((one) => readFileSync(one.path, 'utf8').trimEnd())
        .join('\n\n');
    }
    plan.run = run;
    if (level !== 'named') plan.toolReads = places.instructionFiles ?? [];
    plan.outside = run.accounts || native.some((one) => one.kind === 'server');
    if (places.accounts === true && full && !anyAccount) {
      plan.without.push(
        `your online accounts are left out: name one, or "${ACCOUNTS}", in own_setup`,
      );
    }
  }

  plan.native = native;
  plan.loaded = native.length > 0 || plan.run?.accounts === true;
  const got = [
    ...(native.length > 0 ? [`${title} loads ${counted(native)}`] : []),
    ...(anyAccount && plan.run?.accounts
      ? [
          accounts
            ? 'your online accounts'
            : `the accounts ${namedAccounts.map(accountName).join(', ')}`,
        ]
      : []),
    ...(plan.skills.length > 0 ? [`${PRODUCT_NAME} lists ${counted(plan.skills)}`] : []),
  ];
  plan.line = `own setup ${ownSetupSaying(setting)}: ${got.length > 0 ? got.join('; ') : 'nothing found'}`;
  return plan;
}

/** What `asked` gives a run that `now`, the plan of the setting in force, doesn't, by name. */
export function beyond(asked: OwnPlan, now: OwnPlan): string[] {
  const key = (one: Found): string => [one.tool, one.kind, one.path, one.name].join('\n');
  const has = new Set([...now.native, ...now.skills].map(key));
  const more = [...asked.native, ...asked.skills]
    .filter((one) => !has.has(key(one)))
    .map((one) => one.name);
  if (asked.run?.accounts !== true) return more;
  const { off } = asked.run;
  return now.run?.accounts === true
    ? [...more, ...now.run.off.filter((name) => !off.includes(name))]
    : [...more, 'your online accounts'];
}

/** What the agent is told about the setup it got; empty when there is nothing to say. */
export function ownNote(plan: OwnPlan): string {
  const lines = [
    ...plan.stays.map((one) => `Couldn't be left out: ${one}.`),
    ...(plan.loaded
      ? [
          "Your owner's own setup of your tool is loaded too. Where a personal instruction doesn't fit this job, the job's own rules win: nobody is there to answer, so never ask and wait.",
        ]
      : []),
    ...(plan.without.length > 0
      ? ['', 'This job goes without:', ...plan.without.map((one) => `- ${one}`)]
      : []),
  ];
  return lines.length > 0
    ? ['## Your own setup', '', ...lines].join('\n').replace(/\n\n\n/g, '\n\n')
    : '';
}

/** The section that lists the skills antctl hands over, at most `lines` of them. */
export function skillsSection(skills: readonly Found[], lines: number): string {
  if (skills.length === 0) return '';
  const short = (text: string): string => {
    const one = text.replace(/\s+/g, ' ').trim();
    return one.length > 200 ? `${one.slice(0, 199).trimEnd()}…` : one;
  };
  const more = skills.length - lines;
  return [
    '## Skills you can open',
    '',
    "A skill is how to do one kind of work. When your job matches one, open its file first and follow it; other files it names are in the same folder. These aren't loaded:",
    '',
    ...skills
      .slice(0, lines)
      .map((one) => `- ${one.name} (${one.path}): ${short(one.description ?? 'no description')}`),
    ...(more > 0 ? ['', `${more} more aren't listed.`] : []),
  ].join('\n');
}
