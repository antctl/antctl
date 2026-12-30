// P19 point 11 (fewer, plainer words): `--help` lists the everyday commands and `--help all` the rest
// (FR-15.30); an unknown command is suggested from every command.
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/cli/main.js';
import { runNode } from './helpers.js';

const EVERYDAY = [
  'ui',
  'assign',
  'wait',
  'task',
  'diff',
  'merge',
  'status',
  'doctor',
  'stop',
  'answer',
  'inbox',
  'here',
  'undo',
];

/** The command names `--help` lists in its sections (not the options, "Start here" or `help`). */
function listed(text: string): string[] {
  const names: string[] = [];
  let inSection = false;
  for (const line of text.split('\n')) {
    if (/^(Options|Start here|Commands):/.test(line)) inSection = false;
    else if (/^[A-Z][A-Za-z ,&]+:$/.test(line)) inSection = true;
    else if (inSection) {
      const name = /^ {2}([a-z][a-z-]*)\b/.exec(line)?.[1];
      if (name) names.push(name);
    }
  }
  return names;
}

describe('--help lists the everyday commands, --help all the rest (FR-15.30, P19 point 11)', () => {
  it('--help lists exactly the everyday commands, and says how to see all', () => {
    const help = runNode(['--help']);
    expect(help.code).toBe(0);
    expect(listed(help.stdout).sort()).toEqual([...EVERYDAY].sort());
    expect(help.stdout).toContain('`antctl --help all` lists every command');
    // `help` itself stays listed as Commander's own.
    expect(help.stdout).toMatch(/^ {2}help \[command\]/m);
  });

  it('--help all lists every command, the everyday ones too, in the same sections', () => {
    const all = runNode(['--help', 'all']);
    expect(all.code).toBe(0);
    const names = listed(all.stdout);
    // A hidden command, an older name, is in no list and still works.
    const hidden = COMMANDS.filter((spec) => spec.hidden).map((spec) => spec.name);
    expect(hidden).toContain('decide');
    for (const name of hidden) {
      expect(names, name).not.toContain(name);
      expect(runNode([name, '--help']).stdout).toContain(`Usage: antctl ${name}`);
    }
    const top = COMMANDS.filter((spec) => !spec.hidden).map((spec) => spec.name);
    expect(top.length).toBeGreaterThan(EVERYDAY.length + 20);
    for (const name of top) expect(names, name).toContain(name);
    for (const name of EVERYDAY) expect(names).toContain(name);
    expect(names.length).toBeGreaterThan(listed(runNode(['--help']).stdout).length + 20);
    // The same through `help all`.
    expect(listed(runNode(['help', 'all']).stdout)).toEqual(names);
  });

  it("every command's own --help still works, hidden from the short list or not", () => {
    for (const name of ['goal', 'inbox', 'project', 'daemon']) {
      const help = runNode([name, '--help']);
      expect(help.code, name).toBe(0);
      expect(help.stdout).toContain(`Usage: antctl ${name}`);
    }
  });

  it('an unknown command suggests from every command, not only the few listed', () => {
    const typo = runNode(['goa']);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("unknown command 'goa'");
    expect(typo.stderr).toContain('Did you mean goal?');
    const near = runNode(['asign']);
    expect(near.stderr).toContain('Did you mean assign?');
    const far = runNode(['zzzzzzzz']);
    expect(far.stderr).toContain("unknown command 'zzzzzzzz'");
    expect(far.stderr).not.toContain('Did you mean');
  });
});
