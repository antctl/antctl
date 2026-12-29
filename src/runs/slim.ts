// The slim base (P22): antctl's own short worker prompt, which takes the place of an agent tool's
// own base prompt on a tool that can trim it, and the report lines every first prompt ends with. The
// worker text is R08 round 3's, with the report's five fields as they are today.
import { readFileSync } from 'node:fs';
import { nameOf } from '../adapters/facts.js';
import {
  NO_TRIM,
  TOOL_LEVELS,
  TrimSchema,
  type Base,
  type ToolLevel,
  type Trim,
} from '../adapters/contract.js';
import { levelOfTools } from '../adapters/tool-list.js';
import { UsageError } from '../errors.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { LoadedPart } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { LABELS, REPORT_USAGE, STATUSES } from '../reports/report.js';

/** What `assign --base` takes besides a file: the slim prompt, or the tool's own. */
export const BASE_CHOICES = ['slim', 'full'] as const;

/** A tool level named by a person, a setting or `--tools`, or a usage error listing the levels. */
export function toolLevelOf(text: string): ToolLevel {
  if (!(TOOL_LEVELS as readonly string[]).includes(text)) {
    throw new UsageError(`"${text}" isn't a tool level`, {
      fix: `use one of ${TOOL_LEVELS.join(', ')}`,
    });
  }
  return text as ToolLevel;
}

/** What a task asked for, as its `task.created` row keeps it (P22): only what `assign` was given. */
export interface Asked {
  tools?: ToolLevel;
  /** `file` comes with `baseFile`, an absolute path. */
  base?: Base | 'file';
  baseFile?: string;
}

/**
 * A task's `task.created` body read back as what it asked for. A `tools` that stands for no level is
 * refused: dropping it would give the run its person's or the settings' level, which may be more.
 */
export function askedOf(created: Record<string, unknown>): Asked {
  const tools = levelOfTools(created.tools);
  if (created.tools !== undefined && created.tools !== null && tools === undefined) {
    throw new UsageError(`its tools, ${JSON.stringify(created.tools)}, are no tool level`, {
      fix: `use one of ${TOOL_LEVELS.join(', ')}`,
    });
  }
  const base = created.base;
  const baseFile = created.base_file;
  return {
    ...(tools === undefined ? {} : { tools }),
    ...(base === 'slim' || base === 'full' || base === 'file' ? { base } : {}),
    ...(typeof baseFile === 'string' ? { baseFile } : {}),
  };
}

/** A run's tool level and base once the defaults are applied (P22). */
export interface Wanted {
  tools: ToolLevel;
  base: Base;
  /** A `--base` file's absolute path: its text takes the slim prompt's place. */
  baseFile?: string;
}

/**
 * The level and base a run asks for: the task's own, else its person's `tools`, else the settings';
 * the base is `slim` at every level but `full`, and `full` at `full` (P22).
 */
export function wantedOf(asked: Asked, person: ToolLevel | undefined, setting: ToolLevel): Wanted {
  const tools = asked.tools ?? person ?? setting;
  const base: Base =
    asked.base === 'file' ? 'slim' : (asked.base ?? (tools === 'full' ? 'full' : 'slim'));
  return {
    tools,
    base,
    ...(asked.base === 'file' && asked.baseFile ? { baseFile: asked.baseFile } : {}),
  };
}

/** What the adapter can trim; nothing when it has no `trim()` or it failed (P22). */
export async function trimOf(host: ModHost, part: LoadedPart): Promise<Trim> {
  try {
    return await callChecked(host, part, 'trim', [process.platform], TrimSchema);
  } catch (error) {
    if (error instanceof HostCallError) return NO_TRIM;
    throw error;
  }
}

/** What a run uses once the tool's trim is applied, and whether each request was honoured. */
export interface Used {
  tools: ToolLevel;
  base: Base;
  honoured: { base: boolean; tools: boolean };
}

/**
 * A tool that can't take the slim base gets its own, as does one that takes it only below `full`
 * at `full`; one that can't trim tools gets all of them. A level the tool runs with every tool on
 * this platform (`allTools`) is handed on as asked but recorded as not honoured.
 */
export function usedOf(wanted: Wanted, trim: Trim): Used {
  const tools: ToolLevel = wanted.tools !== 'full' && trim.tools === 'none' ? 'full' : wanted.tools;
  const slimOk = trim.base && !(tools === 'full' && trim.baseAtFull === false);
  const base: Base = wanted.base === 'slim' && !slimOk ? 'full' : wanted.base;
  const allTools = tools !== 'full' && (trim.allTools ?? []).includes(tools);
  return {
    tools,
    base,
    honoured: { base: base === wanted.base, tools: tools === wanted.tools && !allTools },
  };
}

/** A tool as people call it. */
export function toolName(tool: string): string {
  return nameOf(tool);
}

/**
 * The tool level a run really gets on `tool` (P50): the one used, or `full` when the tool can't
 * keep to it, with `limit` saying why. `assign` and `task` word this level, not the one asked.
 */
export function toolsRun(
  tool: string,
  wanted: Wanted,
  trim: Trim,
): { level: ToolLevel; limit?: string } {
  const used = usedOf(wanted, trim);
  if (used.honoured.tools) return { level: used.tools };
  const name = toolName(tool);
  return {
    level: 'full',
    limit: trim.tools === 'none' ? `${name} can't limit its tools` : `${name} runs every tool here`,
  };
}

/**
 * What `assign` says when the tool can't do what was asked (P22): one line each, never a refusal.
 * The `run.started` row's `honoured` is the record; this is the early warning.
 */
export function trimNotes(tool: string, wanted: Wanted, trim: Trim): string[] {
  const name = toolName(tool);
  const used = usedOf(wanted, trim);
  const notes: string[] = [];
  // Its tools are worded where the job's level is (`toolsRun`), so only the base is said here.
  if (!used.honoured.base) {
    notes.push(`${name} can't trim its base; this task runs with its own base`);
  }
  if (trim.tools === 'coarse' && wanted.tools !== 'full') {
    notes.push(`${name} keeps its own tools above "read" level only by sandbox`);
  }
  return notes;
}

/** A `--base` file's text, or why it can't be read now. */
export function baseFileText(file: string): string | { problem: string } {
  try {
    return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trimEnd();
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

/** True when a run at `level` has a shell, so `antctl report` can run (P22). */
export function hasShell(level: ToolLevel): boolean {
  return level === 'shell' || level === 'full';
}

/** The report block a run ends its reply with: the five labelled fields, once, last. */
const REPORT_BLOCK = [
  `${LABELS[0]}: <${STATUSES.join('|')}>`,
  `${LABELS[1]}: <at most 3 lines>`,
  `${LABELS[2]}: <type value; ... (e.g. file src/a.ts), or none>`,
  `${LABELS[3]}: <or none>`,
  `${LABELS[4]}: <or none>`,
].join('\n');

/** With a shell, the command is another way to hand the report in. */
const withCommand = `You can also hand it in by running \`${REPORT_USAGE}\`.`;

/**
 * The slim worker prompt (P22): what a tool that can trim its base gets in place of its own, then
 * antctl's start-up context. With a shell (`shell`, `full`) it also names `antctl report`; below
 * that, the reply's last block is the report.
 */
export function slimPrompt(level: ToolLevel): string {
  return [
    `You are a worker run by ${COMMAND} for one task. Do only that task.`,
    `Work from the brief and the files it names. If something you need is missing or unreadable, report ${LABELS[0]} blocked and say what is missing.`,
    `Tools: read a file before editing it; keep edits small; run only commands the task needs. Never invent files, results or test output; say what you did not run. Put any other problem you notice in ${LABELS[4]}.`,
    'Be short: at most 120 words besides what the task asks you to write.',
    'End your reply with this block, last, once, nothing after it:',
    REPORT_BLOCK,
    `blocked = you cannot do the task (say what is missing). needs-decision = someone must choose; put the question in ${LABELS[3]}.`,
    ...(hasShell(level) ? [withCommand] : []),
  ].join('\n');
}

/**
 * How every first prompt tells the run to end (P22), at every level and base: the block, or on the
 * slim base (which already holds it) a one-line reminder. With a shell, the command works too.
 */
export function reportLines(level: ToolLevel, slim: boolean): string[] {
  if (slim) {
    return [`End your reply with the report block (${LABELS.join(', ')}), as your base says.`];
  }
  return [
    'End your reply with this block, last, once, nothing after it:',
    '',
    REPORT_BLOCK,
    ...(hasShell(level) ? ['', `Or hand the report in by running \`${REPORT_USAGE}\`.`] : []),
  ];
}
