// `antctl setup own`: what you and this folder's project have set up in your agent tools, for which
// tool, and what an agent working here gets of it. Reads only; a tool server's settings are never
// printed.
import { PRODUCT_NAME } from '../name.js';
import path from 'node:path';
import { declaredInstructionFiles } from '../context/build.js';
import { repoOfFolder } from '../context/repo.js';
import { findOwn, isAccount, type Found } from '../own/find.js';
import { planWithLogins, toolPlaces } from '../own/for-run.js';
import type { OwnToolPlaces } from '../own/plan.js';
import { ownSetupOf, ownSetupSaying, ownSetupOption } from '../own/setting.js';
import { allowedEnvironment } from '../proc/env.js';
import type { CommandSpec, Context } from './context.js';
import { collect } from './create.js';
import { withHost } from './host.js';
import { guardedLoader, withLedger } from './open.js';

const within = (folder: string, root: string): boolean => {
  const step = path.relative(path.resolve(root), folder);
  return !step.startsWith('..') && !path.isAbsolute(step);
};

const KIND: Record<Found['kind'], string> = {
  skill: 'skill',
  subagent: 'subagent',
  command: 'command',
  server: 'tool server',
  hook: 'hook on',
  plugin: 'plug-in',
  instructions: 'instructions',
};

const whose = (one: Found): string => (one.scope === 'project' ? 'project' : 'yours');

async function runOwn(ctx: Context, typed: string[] | undefined): Promise<void> {
  const settings = await ctx.settings();
  const folder = path.resolve(ctx.io.cwd);
  const env = allowedEnvironment(settings.runs.baseEnvironment, ctx.io.env);
  const where = { homedir: ctx.io.homedir, env, repo: repoOfFolder(folder) };
  const { tools, setting, project, instructionFiles } = await withLedger(ctx, async (ledger) => {
    const loader = guardedLoader(ctx, ledger);
    const project = (await ledger.projects()).find(
      (one) => one.path !== null && within(folder, one.path),
    )?.name;
    const setting =
      typed === undefined
        ? await ownSetupOf(
            { ledger, home: ctx.home.dir },
            { project, everywhere: settings.runs.ownSetup },
          )
        : ownSetupOption(typed);
    return {
      project,
      setting,
      tools: await withHost(ctx, (host) => toolPlaces(host, loader), settings),
      instructionFiles: await declaredInstructionFiles(loader),
    };
  });

  const found = findOwn(
    new Map(tools.flatMap((one) => (one.places ? [[one.adapter, one.places]] : []))),
    where,
  );
  const plans = await Promise.all(
    tools.map(async (tool: OwnToolPlaces) => ({
      tool,
      plan: await planWithLogins(
        { setting, tools, adapter: tool.adapter, level: 'full', where, instructionFiles },
        ctx.io.env,
      ),
    })),
  );

  if (ctx.json) {
    const shown = (one: Found): object => ({
      kind: one.kind,
      name: one.name,
      scope: one.scope,
      tool: one.tool,
      path: one.path,
      ...(one.description ? { description: one.description } : {}),
      ...(isAccount(one) ? { account: true } : {}),
    });
    const agents = plans.map(({ tool, plan }) => ({
      tool: tool.adapter,
      line: plan.line,
      loads: plan.native.map(shown),
      lists: plan.skills.map((one) => one.name),
      without: plan.without,
    }));
    ctx.io.stdout(
      `${JSON.stringify({ folder, project: project ?? null, ownSetup: setting, found: found.map(shown), agents }, null, 2)}\n`,
    );
    return;
  }

  const lines = [
    `own setup in ${folder}${project ? ` (project ${project})` : ''}: ${ownSetupSaying(setting)}`,
    '',
    "skills, for every tool's agents:",
  ];
  const skills = new Map<string, Found[]>();
  for (const one of found.filter((item) => item.kind === 'skill')) {
    skills.set(one.name, [...(skills.get(one.name) ?? []), one]);
  }
  const given = new Set(
    plans.flatMap(({ plan }) =>
      [...plan.skills, ...plan.native.filter((one) => one.kind === 'skill')].map((one) => one.name),
    ),
  );
  for (const [name, copies] of skills) {
    const paths = [...new Set(copies.map((one) => path.dirname(one.path)))];
    lines.push(
      `  ${name} (${whose(copies[0]!)}${given.has(name) ? '' : ', left out'}): ${paths.join(', ')}`,
    );
  }
  if (skills.size === 0) lines.push('  (none found)');
  for (const { tool, plan } of plans) {
    lines.push('', `${tool.title}:`);
    const own = found.filter((one) => one.tool === tool.adapter && one.kind !== 'skill');
    for (const one of own) {
      const gets =
        plan.native.includes(one) ||
        plan.native.some((n) => n.path === one.path && n.name === one.name && n.kind === one.kind);
      const state = gets
        ? 'an agent here gets it'
        : one.kind === 'server' &&
            plan.without.some((line) => line.startsWith(`${one.name}: it needs a login`))
          ? 'left out: it needs a login'
          : isAccount(one)
            ? 'left out: an online account of yours, name it to give it'
            : tool.places?.loads.all.includes(one.kind) === true
              ? 'left out by this setting'
              : tool.places?.moved === true ||
                  tool.places?.loads.project.includes(one.kind) !== true
                ? `left out: ${PRODUCT_NAME} can't hand it to ${tool.title}`
                : 'left out by this setting';
      lines.push(`  ${KIND[one.kind]} ${one.name} (${whose(one)}): ${state}`);
    }
    if (own.length === 0) lines.push('  (nothing of its own found)');
    lines.push(`  ${plan.line}`);
    if (plan.variables) {
      lines.push(
        `  your variables your own tool servers name, passed on: ${Object.keys(plan.variables).sort().join(', ')}`,
      );
    }
    for (const one of plan.without) lines.push(`  ${one}`);
  }
  lines.push(
    '',
    'A job, a flow step, a person, a process or a project can take less: `own_setup` is all, project, skills, none or names.',
  );
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

const ownCommand: CommandSpec = {
  name: 'own',
  summary: 'what you and this project set up in your agent tools, and what an agent here gets',
  needsHome: true,
  configure(command) {
    command.option(
      '--own-setup <what>',
      'look as if this were said: all, project, skills, none or names (repeatable)',
      collect,
    );
  },
  async run(ctx, _args, options) {
    await runOwn(ctx, options.ownSetup as string[] | undefined);
  },
};

export const setupCommand: CommandSpec = {
  name: 'setup',
  summary: `your own setup of your agent tools, as ${PRODUCT_NAME} sees it`,
  needsHome: true,
  subcommands: [ownCommand],
  async run(ctx) {
    await runOwn(ctx, undefined);
  },
};
