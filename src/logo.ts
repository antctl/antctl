// The antctl ant-head mark (P37): the logo in Unicode half blocks for any terminal, plus its
// dual-theme brand emerald (#15a36d). Dependency-free so `cli/help-table.ts` can load it on the
// fast `--help` path without importing Commander or chalk. Change `LOGO_COLOR.hex` (or run
// `node scripts/render-logo.mjs --color #rrggbb`) to recolour every terminal and image surface.

/**
 * The brand colour of the ant mark: balanced emerald green (5.5:1 on `#11141b` dark tiles,
 * 5.0:1 on `#1e1e1e` dark terminals, 3.35:1 on `#ffffff` light backgrounds), and its nearest
 * basic 16-colour name.
 */
export const LOGO_COLOR = {
  hex: '#15a36d',
  basic: 'green',
} as const;

/** The ant mark in half blocks, drawn from `assets/icon.svg` by `scripts/render-logo.mjs`; don't edit by hand. */
export const LOGO_LINES: readonly string[] = [
  ' ▄███▄▄          ▄▄▄▄',
  '▀▀▀▀ ▀██       ▄█▀▀▀▀▀',
  '     ▄▄██▄▄▄▄▄██',
  '  ▄██████████████▄',
  ' ▄███     ▀███   ▀█',
  '  ████     ███   ▄█',
  '  ▀████████████████',
  '    ▀▀███████   ██',
  '        ▀▀▀██  █▀',
];

/** Display width of the widest line in `LOGO_LINES`. */
export const LOGO_WIDTH = 22;

/** The output stream shape checked when colouring the ANSI logo. */
export interface LogoStream {
  isTTY?: boolean;
  getColorDepth?: (env?: NodeJS.ProcessEnv) => number;
}

/** Parses `#rrggbb` into RGB bytes, falling back to emerald if malformed. */
function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return [21, 163, 109];
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

/** Nearest xterm 256-colour cube index (16..231) for an RGB triple. */
function rgbToAnsi256(r: number, g: number, b: number): number {
  const levels = [0, 95, 135, 175, 215, 255];
  const nearest = (v: number): number => {
    let best = 0;
    for (let i = 1; i < levels.length; i++) {
      if (Math.abs(levels[i]! - v) < Math.abs(levels[best]! - v)) best = i;
    }
    return best;
  };
  return 16 + 36 * nearest(r) + 6 * nearest(g) + nearest(b);
}

/**
 * Renders the half-block ant logo with ANSI colour derived from `LOGO_COLOR.hex`: 24-bit RGB
 * when truecolor is supported, nearest 256-colour cube index on 256-colour terminals, green
 * (code 32) on 16-colour terminals, and plain characters when `NO_COLOR` is set or output is not
 * a TTY.
 */
export function renderAnsiLogo(
  env: NodeJS.ProcessEnv = process.env,
  output: LogoStream = process.stdout,
): string {
  const plain = LOGO_LINES.join('\n');
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return plain;
  if (output.isTTY !== true) return plain;
  const bits = typeof output.getColorDepth === 'function' ? output.getColorDepth(env) : 4;
  const [r, g, b] = hexToRgb(LOGO_COLOR.hex);
  if (bits >= 24) return `\x1b[38;2;${r};${g};${b}m${plain}\x1b[39m`;
  if (bits >= 8) return `\x1b[38;5;${rgbToAnsi256(r, g, b)}m${plain}\x1b[39m`;
  if (bits >= 4) return `\x1b[32m${plain}\x1b[39m`;
  return plain;
}
