// The UI's colours: the prototype's "Terminal" look, drawn at the colour depth the terminal
// supports, and none at all with `NO_COLOR`.
import chalk from 'chalk';
import { LOGO_COLOR } from '../logo.js';
import type { Tone } from './model.js';

/** How many colours the UI draws with. */
export type ColorDepth = 'none' | '16' | '256' | 'truecolor';

/** A tone's exact value and the nearest of the 16 basic colours. */
type Palette = Record<Tone, { hex: string; basic: string }>;

const DARK: Palette = {
  text: { hex: '#e8dcc4', basic: 'white' },
  muted: { hex: '#8f8573', basic: 'gray' },
  dim: { hex: '#7d7362', basic: 'gray' },
  accent: { hex: '#f2b84b', basic: 'yellow' },
  ok: { hex: '#a7c080', basic: 'green' },
  run: { hex: '#7fbbb3', basic: 'cyan' },
  wait: { hex: '#e69875', basic: 'magenta' },
  bad: { hex: '#e67e80', basic: 'red' },
  // P45: a stopped row is a muted red; an open session's root a calm jade green, apart from done's olive.
  stopped: { hex: '#a8686a', basic: 'red' },
  this: { hex: '#5e9f7c', basic: 'green' },
  // P42: a model, a `you` step and a command each read apart from the people and the states.
  model: { hex: '#7a9fd8', basic: 'blue' },
  you: { hex: '#d699b6', basic: 'magentaBright' },
  cmd: { hex: '#83c092', basic: 'cyanBright' },
  // P37: the ant mark's green, for the logo and the name in the header.
  brand: { hex: LOGO_COLOR.hex, basic: LOGO_COLOR.basic },
};

/** The same tones for a terminal with a light background, each easy to read on white. */
const LIGHT: Palette = {
  text: { hex: '#2b2620', basic: 'black' },
  muted: { hex: '#554d42', basic: 'gray' },
  dim: { hex: '#6b6255', basic: 'gray' },
  accent: { hex: '#8a5a00', basic: 'yellow' },
  ok: { hex: '#4b6b1f', basic: 'green' },
  run: { hex: '#1f6f68', basic: 'cyan' },
  wait: { hex: '#a8441a', basic: 'magenta' },
  bad: { hex: '#b3262b', basic: 'red' },
  stopped: { hex: '#8a4446', basic: 'red' },
  this: { hex: '#1f6b45', basic: 'green' },
  model: { hex: '#2f5fa8', basic: 'blue' },
  you: { hex: '#9a3f70', basic: 'magenta' },
  cmd: { hex: '#2f6f45', basic: 'cyan' },
  brand: { hex: '#0f6b4f', basic: LOGO_COLOR.basic },
};

let light = false;

/** Which set of colours is drawn with: the one for a light background, or for a dark one. */
export function setLight(on: boolean): void {
  light = on;
}

/** The depth your terminal supports: none when `NO_COLOR` is set (no-color.org), else what Node reads. */
export function colorDepth(
  env: NodeJS.ProcessEnv,
  output: { isTTY?: boolean; getColorDepth?: (env?: NodeJS.ProcessEnv) => number },
): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'none';
  if (output.isTTY !== true || typeof output.getColorDepth !== 'function') return 'none';
  const bits = output.getColorDepth(env);
  return bits >= 24 ? 'truecolor' : bits >= 8 ? '256' : bits >= 4 ? '16' : 'none';
}

/** Sets the renderer's colour level; with none, nothing drawn carries a colour or a style. */
export function setColorDepth(depth: ColorDepth): void {
  chalk.level = depth === 'none' ? 0 : depth === '16' ? 1 : depth === '256' ? 2 : 3;
}

/** The value Ink takes for a tone at `depth`; undefined draws no colour. */
export function toneColor(tone: Tone, depth: ColorDepth): string | undefined {
  if (depth === 'none') return undefined;
  const tones = light ? LIGHT : DARK;
  return depth === '16' ? tones[tone].basic : tones[tone].hex;
}

/** The one background a selected row is drawn on, across the whole width of its lines (P42). */
export const selectionColor = (depth: ColorDepth): string | undefined => {
  if (depth === 'none') return undefined;
  if (depth === '16') return light ? 'white' : 'blackBright';
  return light ? '#efe6d2' : '#3d3628';
};

/**
 * A tone drawn on the selection: the same colour, except the dim ones, which would sink into the
 * background and take the muted or the plain tone.
 */
export function selectedToneColor(tone: Tone, depth: ColorDepth): string | undefined {
  const lifted: Tone = tone === 'dim' ? (depth === '16' ? 'text' : 'muted') : tone;
  return toneColor(depth === '16' && lifted === 'muted' ? 'text' : lifted, depth);
}
