// The known tools: those with a ready adapter, and those whose docs leave something out.
import { copilot } from './copilot.js';
import { droid } from './droid.js';
import { geminiCli } from './gemini-cli.js';
import { goose } from './goose.js';
import { grokBuild } from './grok-build.js';
import { kimi } from './kimi.js';
import { pi } from './pi.js';
import { qwenCode } from './qwen-code.js';
import type { KnownTool, KnownWithout } from './types.js';
import { vibe } from './vibe.js';

export const READY_TOOLS: readonly KnownTool[] = [
  copilot,
  droid,
  kimi,
  pi,
  vibe,
  qwenCode,
  grokBuild,
  goose,
  geminiCli,
];

export const WITHOUT_ADAPTER: readonly KnownWithout[] = [
  {
    name: 'kiro-cli',
    label: 'Kiro CLI',
    docs: 'https://kiro.dev/docs/cli/headless/',
    why: "its docs don't say how a run that went well tells its session id, which --resume-id needs",
  },
  {
    name: 'cline',
    label: 'Cline CLI',
    docs: 'https://docs.cline.bot/cline-cli/cli-reference',
    why: "its docs don't say whether its last line, run_result, holds the session id, which --id needs",
  },
  {
    name: 'auggie',
    label: 'Auggie CLI',
    docs: 'https://docs.augmentcode.com/cli/reference',
    why: "its docs don't say how a run tells its session id, and what --print does with a tool that needs approval",
  },
  {
    name: 'crush',
    label: 'Crush',
    docs: 'https://github.com/charmbracelet/crush/blob/main/internal/cmd/run.go',
    why: "its docs don't say how a run tells its session id, which --session needs",
  },
  {
    name: 'amp',
    label: 'Amp',
    docs: 'https://ampcode.com/docs/cli/execute-mode',
    why: 'its docs name no "don\'t ask" flag, only your own setting amp.dangerouslyAllowAll',
  },
];

/** The ready adapter for `name`: the tool's name here, or its command, e.g. `grok`. */
export const readyTool = (name: string): KnownTool | undefined =>
  READY_TOOLS.find((one) => one.name === name) ?? READY_TOOLS.find((one) => one.program === name);

export const toolWithout = (name: string): KnownWithout | undefined =>
  WITHOUT_ADAPTER.find((one) => one.name === name);
