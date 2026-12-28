// `antctl check --tool <name>`: prints one agent tool's check line by line, or as JSON, and exits
// non-zero unless every step passed.
import { AppError } from '../errors.js';
import { CHECK_EFFORT, type Effort } from '../lanes/effort.js';
import { COMMAND } from '../name.js';
import { checkAdapter, type ToolCheck, type ToolStep } from '../runs/check-tool.js';
import { withCheckHarness } from './check.js';
import type { Context } from './context.js';

const LABELS: Record<ToolStep['result'], string> = {
  ok: 'ok',
  failed: 'failed',
  note: 'note',
  warning: 'warning',
  'not-tried': 'not tried',
};

/** A step as printed, with how to fix it under it. */
export function stepLines(step: ToolStep): string {
  const line = `${LABELS[step.result].padEnd(11)}${step.step.padEnd(14)}${step.text}`.trimEnd();
  const fix = (step.fix?.split('\n') ?? []).map((one) => `${' '.repeat(11)}${one}`);
  return [line, ...fix].join('\n');
}

/** The check's last line. */
export function resultLine({ tool, result, steps }: ToolCheck): string {
  if (result === 'not-tried') return `${tool}: everything but the turns was checked`;
  if (result === 'failed') {
    const failed = steps.filter((one) => one.result === 'failed').map((one) => one.step);
    return `${tool} doesn't work yet: ${failed.join(', ')} failed`;
  }
  const warned = steps.some((one) => one.result === 'warning');
  return `${tool} works: every step passed${warned ? ', with a warning' : ''}`;
}

export async function checkOneTool(
  ctx: Context,
  tool: string,
  effort: Effort = CHECK_EFFORT,
): Promise<void> {
  const settings = await ctx.settings();
  const command = `${COMMAND} check --tool ${tool}`;
  const check = await withCheckHarness(ctx, settings, command, (deps) =>
    checkAdapter(deps, tool, effort, (step) => {
      if (!ctx.json) ctx.io.stdout(`${stepLines(step)}\n`);
    }),
  );
  ctx.io.stdout(ctx.json ? `${JSON.stringify(check, null, 2)}\n` : `${resultLine(check)}\n`);
  if (check.result !== 'passed') {
    throw new AppError(check.result === 'failed' ? 'the check failed' : "the turns weren't tried", {
      fix: `see the lines above; then run \`${command}\` again`,
    });
  }
}
