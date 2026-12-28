// A fleet to post somewhere (P55 C, `fleet save --share`): without your projects, folders and the
// models only this computer has, with known secrets hidden, and a list of what to read before you
// post it. Nothing is sent anywhere.
import { homedir, userInfo } from 'node:os';
import { shippedFacts } from '../adapters/facts.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import { TIER_RANK } from '../lanes/pick.js';
import type { HiddenValue } from '../redact/patterns.js';
import { SECRET_PATTERNS, storedPatterns } from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';

/** A shipped tool that runs one company's own models: others may well have it too. */
const commonTool = (tool: string): boolean =>
  shippedFacts().some(
    (one) => one.tool === tool && one.runsModels !== undefined && one.runsModels !== '{provider}',
  );

/** True for a model others are unlikely to have: of another tool, or of no known vendor. */
export function machineOnly(lanes: LanesFile, name: string): boolean {
  const lane = lanes.lanes[name];
  return !lane || !commonTool(lane.tool) || lane.vendor === 'unknown';
}

/** A model others are likely to have in place of `name`: of the same tier, else the nearest above. */
export function commonLane(lanes: LanesFile, name: string): string | undefined {
  const tier = TIER_RANK[lanes.lanes[name]?.tier ?? 'mid'];
  return Object.entries(lanes.lanes)
    .filter(([one]) => !machineOnly(lanes, one))
    .map(([one, lane]) => ({ one, far: TIER_RANK[lane.tier] - tier }))
    .sort((a, b) => Number(a.far < 0) - Number(b.far < 0) || Math.abs(a.far) - Math.abs(b.far))[0]
    ?.one;
}

export interface SharedText {
  text: string;
  /** What to read before posting it, each with its line. */
  read: string[];
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The fleet's text without known secrets and your home folder, and the lines worth a look. */
export function readyToShare(
  source: string,
  about: {
    projects: readonly string[];
    folders: readonly string[];
    hidden: readonly HiddenValue[];
  },
): SharedText {
  let text = redactText(source, [...storedPatterns(about.hidden), ...SECRET_PATTERNS]).value;
  const found: [RegExp, string][] = [];
  // A folder is written with either slash, or with doubled ones.
  const slashed = (folder: string): string =>
    folder
      .split(/[\\/]+/)
      .map(escaped)
      .join('[\\\\/]+');
  for (const folder of [...about.folders].sort((a, b) => b.length - a.length)) {
    text = text.replace(new RegExp(slashed(folder), 'gi'), '<folder>');
  }
  text = text.replace(new RegExp(slashed(homedir()), 'gi'), '~');
  for (const project of about.projects) {
    found.push([
      new RegExp(`(?<![\\w-])${escaped(project)}(?![\\w-])`, 'i'),
      `your project's name`,
    ]);
  }
  const user = userInfo().username;
  if (user.length > 2) found.push([new RegExp(`\\b${escaped(user)}\\b`, 'i'), 'your user name']);
  found.push(
    [/[\w.+-]+@[\w-]+\.[\w.]+/, 'an e-mail address'],
    [/\b[A-Za-z]:[\\/]|(?<![\w/])\/(?:home|Users|var|opt)\//, 'a folder of this computer'],
    [/\[(redacted|hidden:)[^\]]*\]/i, 'a secret that was hidden'],
    [/https?:\/\//, 'a link'],
  );
  const read: string[] = [];
  text.split('\n').forEach((line, at) => {
    const what = found.filter(([pattern]) => pattern.test(line)).map(([, name]) => name);
    if (what.length > 0) {
      const clip = line.trim().length > 90 ? `${line.trim().slice(0, 89)}…` : line.trim();
      read.push(`line ${at + 1}, ${[...new Set(what)].join(' and ')}: ${clip}`);
    }
  });
  return { text, read };
}
