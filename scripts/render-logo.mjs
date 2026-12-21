// Generates the antctl SVG and 512x512 PNG logo assets, and the terminal mark in src/logo.ts, from one
// brand colour and one drawing (P37).
// Reads `LOGO_COLOR.hex` from `src/logo.ts` by default, or pass `--color #rrggbb` to recolour
// both `src/logo.ts` and every SVG/PNG in one step.
//
// Usage:
//   node scripts/render-logo.mjs
//   node scripts/render-logo.mjs --color #15a36d
//   node scripts/render-logo.mjs --color #0ea5e9 --tile #0f172a --mirror ../../docs/assets

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOGO_TS = resolve(ROOT, 'src/logo.ts');
const DEFAULT_OUT = resolve(ROOT, 'assets');
const DEFAULT_TILE = '#11141b';
const SIZE = 512;

const HEX_RE = /^#[0-9a-f]{6}$/i;

function parseArgs(argv) {
  let color;
  let tile = DEFAULT_TILE;
  let out = DEFAULT_OUT;
  const mirrors = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--color' && argv[i + 1]) color = argv[++i];
    else if (arg === '--tile' && argv[i + 1]) tile = argv[++i];
    else if (arg === '--out' && argv[i + 1]) out = resolve(argv[++i]);
    else if (arg === '--mirror' && argv[i + 1]) mirrors.push(resolve(argv[++i]));
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/render-logo.mjs [--color #rrggbb] [--tile #rrggbb] [--out dir] [--mirror dir]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { color, tile, out, mirrors };
}

function readBrandHex() {
  const src = readFileSync(LOGO_TS, 'utf8');
  const m = /hex:\s*'(#[0-9a-f]{6})'/i.exec(src);
  if (!m) throw new Error(`Could not read LOGO_COLOR.hex from ${LOGO_TS}`);
  return m[1];
}

function updateBrandHex(hex) {
  const src = readFileSync(LOGO_TS, 'utf8');
  const next = src.replace(/(hex:\s*')#[0-9a-f]{6}(')/i, `$1${hex.toLowerCase()}$2`);
  if (next !== src) writeFileSync(LOGO_TS, next, 'utf8');
}

// Tile-friendly 45-degree 3/4 side-turned ant-head mark: sweeping asymmetric antennae, sculpted
// solid head with naturally foreshortened eyes, and curved twin mandibles (16x16 to 512x512).
function markGroup(color) {
  return `  <g color="${color}" fill="currentColor">
    <path d="M 242 194 C 216 138, 186 92, 142 82 C 108 74, 78 92, 62 118 C 55 129, 63 144, 77 144 C 94 144, 108 128, 130 120 C 154 112, 182 148, 208 202 Z" />
    <path d="M 316 190 C 338 134, 370 94, 408 90 C 434 88, 456 106, 464 128 C 468 139, 458 150, 446 148 C 432 144, 422 128, 404 126 C 382 124, 358 156, 340 202 Z" />
    <path fill-rule="evenodd" d="M 254 174 C 334 174, 396 212, 412 268 C 424 312, 412 362, 386 408 C 376 426, 364 440, 352 446 C 345 449, 340 443, 343 436 C 356 408, 360 384, 348 370 C 338 358, 320 362, 306 374 C 292 386, 288 412, 298 442 C 301 450, 294 456, 286 454 C 246 446, 192 424, 146 388 C 94 346, 74 294, 86 246 C 98 198, 168 174, 254 174 Z M 268 317 C 256 340, 220 345, 187 328 C 155 311, 139 278, 152 255 C 164 232, 200 227, 233 244 C 265 261, 281 294, 268 317 Z M 394 286 C 394 314, 376 336, 354 336 C 332 336, 314 314, 314 286 C 314 258, 332 236, 354 236 C 376 236, 394 258, 394 286 Z" />
  </g>`;
}

function buildIconSvg(color) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
${markGroup(color)}
</svg>
`;
}

function buildLogoSvg(color, tileBg) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect x="16" y="16" width="480" height="480" rx="112" fill="${tileBg}" />
  <g transform="translate(256 260) scale(0.78) translate(-256 -266)">
${markGroup(color)}
  </g>
</svg>
`;
}

async function launchBrowser() {
  for (const opts of [{ channel: 'chrome' }, { channel: 'msedge' }, { headless: true }]) {
    try {
      return await chromium.launch(opts);
    } catch {
      // Try next installed browser channel.
    }
  }
  throw new Error('Could not launch Chrome, Edge, or Chromium via playwright-core');
}

async function svgToPng(page, svg) {
  const b64 = Buffer.from(svg, 'utf8').toString('base64');
  await page.setContent(
    `<!doctype html><html><body style="margin:0;padding:0;background:transparent"><img src="data:image/svg+xml;base64,${b64}" width="${SIZE}" height="${SIZE}" style="display:block"/></body></html>`,
  );
  return await page.screenshot({ type: 'png', omitBackground: true });
}

// The terminal mark: the icon cropped to the mark, drawn at MARK_COLS x MARK_PX pixels, two pixel rows
// per line with half blocks, so it is the same shape as the images.
const MARK_COLS = 22;
const MARK_PX = 18;
const MARK_BOX = [55, 74, 415, 384];

/* global document, Image -- this function body runs in the browser page */
async function svgToHalfBlocks(page, svg) {
  await page.setContent('<canvas id="c"></canvas>');
  return await page.evaluate(
    async ({ svg, w, h, box }) => {
      const img = new Image();
      img.src = `data:image/svg+xml;base64,${btoa(svg)}`;
      await img.decode();
      const canvas = document.getElementById('c');
      canvas.width = w;
      canvas.height = h;
      const g = canvas.getContext('2d');
      g.drawImage(img, box[0], box[1], box[2], box[3], 0, 0, w, h);
      const data = g.getImageData(0, 0, w, h).data;
      const on = (x, y) => y < h && data[(y * w + x) * 4 + 3] > 110;
      const lines = [];
      for (let y = 0; y < h; y += 2) {
        let line = '';
        for (let x = 0; x < w; x++) {
          const top = on(x, y);
          const bottom = on(x, y + 1);
          line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
        }
        lines.push(line.replace(/\s+$/, ''));
      }
      return lines;
    },
    { svg, w: MARK_COLS, h: MARK_PX, box: MARK_BOX },
  );
}

function updateLogoLines(lines) {
  const width = Math.max(...lines.map((line) => line.length));
  const src = readFileSync(LOGO_TS, 'utf8');
  const next = src
    .replace(
      /export const LOGO_LINES: readonly string\[\] = \[[\s\S]*?\n\];/,
      `export const LOGO_LINES: readonly string[] = [\n${lines.map((line) => `  '${line}',`).join('\n')}\n];`,
    )
    .replace(/export const LOGO_WIDTH = \d+;/, `export const LOGO_WIDTH = ${width};`);
  if (next !== src) writeFileSync(LOGO_TS, next, 'utf8');
}

const args = parseArgs(process.argv.slice(2));
const color = (args.color ?? readBrandHex()).toLowerCase();
const tile = args.tile.toLowerCase();

if (!HEX_RE.test(color)) throw new Error(`Invalid --color '${color}' (expected #rrggbb)`);
if (!HEX_RE.test(tile)) throw new Error(`Invalid --tile '${tile}' (expected #rrggbb)`);

if (args.color) updateBrandHex(color);

const iconSvg = buildIconSvg(color);
const logoSvg = buildLogoSvg(color, tile);

const browser = await launchBrowser();
let iconPng;
let logoPng;
let markLines;
try {
  const page = await browser.newPage({
    viewport: { width: SIZE, height: SIZE },
    deviceScaleFactor: 1,
  });
  iconPng = await svgToPng(page, iconSvg);
  logoPng = await svgToPng(page, logoSvg);
  markLines = await svgToHalfBlocks(page, iconSvg);
} finally {
  await browser.close();
}

updateLogoLines(markLines);
console.log(`wrote the ${markLines.length}-line terminal mark -> ${LOGO_TS}`);

const targets = [args.out, ...args.mirrors];
for (const dir of targets) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'icon.svg'), iconSvg, 'utf8');
  writeFileSync(resolve(dir, 'logo.svg'), logoSvg, 'utf8');
  writeFileSync(resolve(dir, 'icon.png'), iconPng);
  writeFileSync(resolve(dir, 'logo.png'), logoPng);
  console.log(`wrote icon.{svg,png} and logo.{svg,png} (${color}) -> ${dir}`);
}
