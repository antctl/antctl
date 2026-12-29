// Your own setup in a run (`own_setup`) and a built-in review: the values, what one run gets from a
// made-up home and project, and how a reviewer's answer is read back. No tool is started.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunSpec, ToolLevel } from '../src/adapters/contract.js';
import {
  onlyNarrows,
  ownSetupOption,
  ownSetupValue,
  staysWithin,
  type OwnSetup,
} from '../src/own/setting.js';
import { beyond, planOwn, type OwnPlan } from '../src/own/plan.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import { reviewAsk, reviewLine, reviewReply, saying, type Look } from '../src/review/builtin.js';
import { tempDir } from './helpers.js';

function put(root: string, name: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
}
const skill = (name: string): string => `---\nname: ${name}\ndescription: does ${name}\n---\n`;

/** A home with Claude Code's personal setup and a project with its own. */
function machine() {
  const home = tempDir();
  const repo = tempDir();
  put(home, '.claude/skills/mine/SKILL.md', skill('mine'));
  put(home, '.claude/skills/both/SKILL.md', skill('both'));
  put(
    home,
    '.claude.json',
    JSON.stringify({
      mcpServers: { notes: { command: 'notes' } },
      claudeAiMcpEverConnected: ['claude.ai Mail'],
    }),
  );
  put(repo, '.claude/skills/ours/SKILL.md', skill('ours'));
  put(repo, '.claude/skills/both/SKILL.md', skill('both'));
  return { home, repo };
}

function plan(
  setting: OwnSetup,
  adapter = 'claude-code',
  projectHidden?: string,
  made = machine(),
  level: ToolLevel = 'full',
): OwnPlan {
  return planOwn({
    setting,
    tools: [
      { adapter: 'claude-code', title: 'Claude Code', places: claude.ownSetup() },
      { adapter: 'codex', title: 'Codex', places: codex.ownSetup() },
    ],
    adapter,
    level,
    where: {
      homedir: made.home,
      env: {},
      repo: { root: made.repo, work: made.repo },
    },
    instructionFiles: ['AGENTS.md', 'CLAUDE.md'],
    ...(projectHidden === undefined ? {} : { projectHidden }),
  });
}
const names = (found: readonly { name: string }[]): string[] => found.map((one) => one.name).sort();

describe('own_setup', () => {
  it('takes a level or names, with a minus to leave one out', () => {
    expect(ownSetupOption(['skills'])).toBe('skills');
    expect(ownSetupOption(['mine,-notes', 'all'])).toEqual(['mine', '-notes', 'all']);
    expect(() => ownSetupOption(['a,,b'])).toThrow('names nothing');
    expect(ownSetupValue('project')).toBe('project');
    expect(ownSetupValue('most')).toBeUndefined();
    expect(ownSetupValue([])).toBeUndefined();
    // Anybody who assigns may say what can only take away.
    expect(onlyNarrows('none')).toBe(true);
    expect(onlyNarrows(['skills', '-mine'])).toBe(true);
    expect(onlyNarrows('project')).toBe(false);
    expect(onlyNarrows(['-mine'])).toBe(false);
  });

  it('tells what goes beyond the setting in force', () => {
    expect(staysWithin('all', 'all')).toBe(true);
    expect(staysWithin(['project', '-hooks'], 'all')).toBe(true);
    expect(staysWithin(['all', 'accounts'], 'all')).toBe(false);
    expect(staysWithin(['Mail'], 'all')).toBe(false);
    expect(staysWithin('all', 'skills')).toBe(false);
    expect(staysWithin('all', ['-notes'])).toBe(false);
    const made = machine();
    const of = (setting: OwnSetup): OwnPlan => plan(setting, 'claude-code', undefined, made);
    // By name it gets less than all; an online account is more, and so is what was left out.
    expect(beyond(of(['notes', 'mine']), of('all'))).toEqual([]);
    expect(beyond(of(['all', 'Mail']), of('all'))).toEqual(['your online accounts']);
    expect(beyond(of('all'), of(['-notes']))).toEqual(['notes']);
  });

  it('is nothing at all with "none"', () => {
    const got = plan('none');
    expect(got.run).toBeUndefined();
    expect([got.skills, got.native, got.without]).toEqual([[], [], []]);
    expect(got.loaded).toBe(false);
  });

  it('loads the tool’s own, without your online accounts unless they are named', () => {
    const all = plan('all');
    expect(names(all.native)).toContain('notes');
    expect(all.run?.accounts).toBe(false);
    expect(all.run?.off).not.toContain('claude.ai Mail');
    expect(all.native.map((one) => one.name)).not.toContain('claude.ai Mail');
    expect(all.without.join('\n')).toContain('your online accounts are left out');
    expect(plan(['all', 'accounts']).run?.accounts).toBe(true);
    expect(plan(['Mail']).run?.accounts).toBe(true);
  });

  it('leaves out what has a minus, and says one that names nothing', () => {
    const got = plan(['-notes', '-nothing']);
    expect(names(got.native)).not.toContain('notes');
    expect(got.run?.off).toContain('notes');
    expect(got.without.join('\n')).toContain('-nothing: nothing is set up by that name');
  });

  it('below the full tool level Claude Code reads your settings and not the project’s', () => {
    const made = machine();
    put(made.home, '.claude/agents/helper.md', skill('helper'));
    put(made.repo, '.claude/agents/local.md', skill('local'));
    const sources = (own: OwnPlan): string | undefined => {
      const { args } = claude.startCommand({
        dir: made.home,
        model: 'haiku',
        own: own.run,
      } as RunSpec);
      return args[args.indexOf('--setting-sources') + 1];
    };
    for (const level of ['read', 'edit', 'shell'] as const) {
      const all = plan('all', 'claude-code', undefined, made, level);
      expect(sources(all), level).toBe('user');
      expect(names(all.native), level).toEqual(['helper']);
      expect(all.without.join('\n'), level).toContain("the project's settings");
      // The project's skills still come, listed by antctl.
      expect(names(all.skills), level).toContain('ours');
      const project = plan('project', 'claude-code', undefined, made, level);
      expect(sources(project), level).toBe('');
    }
    expect(sources(plan('all', 'claude-code', undefined, made))).toBe('user,project,local');
    expect(sources(plan('project', 'claude-code', undefined, made))).toBe('project');
  });

  it('gets exactly the names given, and says what the tool goes without', () => {
    const got = plan(['notes'], 'codex');
    expect(got.without).toEqual([
      'notes is set up for Claude Code; this job runs on Codex and goes without it',
    ]);
  });

  it('lists a skill once for a tool that doesn’t load it, the project’s before yours', () => {
    const made = machine();
    const got = plan('all', 'codex', undefined, made);
    expect(names(got.skills)).toEqual(['both', 'mine', 'ours']);
    expect(got.skills.find((one) => one.name === 'both')?.path.startsWith(made.repo)).toBe(true);
    // Claude Code loads them itself, so antctl lists none of those.
    expect(plan('all', 'claude-code', undefined, made).skills).toEqual([]);
    expect(names(plan('skills', 'claude-code', undefined, made).skills)).toEqual([
      'both',
      'mine',
      'ours',
    ]);
  });

  it('gives nothing of a limited project’s setup to another company, and says why', () => {
    const got = plan('all', 'codex', 'the project’s own setup is left out');
    expect(names(got.skills)).toEqual(['both', 'mine']);
    expect(got.without).toContain('the project’s own setup is left out');
  });
});

describe('a built-in review', () => {
  const look = (form: Look['form'], empty = false): Look => ({
    line: 'Reviewed by: x.',
    form,
    reads: true,
    empty,
    shas: ['abc'],
  });
  const found = { findings: [{ file: 'a.ts', line: 3, what: 'breaks\non empty' }] };
  const cwd = path.resolve('review-folder');

  it('gives pass or fail with file and line, in the form of who asked', () => {
    expect(reviewReply({ findings: [] }, look('flow'), cwd)).toContain('ANSWER: pass');
    const fail = reviewReply(found, look('flow'), cwd);
    expect(fail).toContain('- a.ts:3: breaks on empty');
    expect(fail).toContain('ANSWER: fail');
    expect(reviewReply(found, look('script'), cwd)).toContain(
      '{"pass":false,"findings":[{"file":"a.ts","line":3,"what":"breaks on empty"}]}',
    );
    const job = reviewReply(found, look('job'), cwd);
    expect(job).toContain('SUMMARY: fail: 1 finding');
    expect(job).toContain('review abc changes-requested');
    expect(reviewReply({ findings: [] }, look('job'), cwd)).toContain('review abc approve');
  });

  it('never passes an answer it can’t read, or with nothing to look at', () => {
    for (const reply of [
      reviewReply(null, look('flow'), cwd),
      reviewReply({ findings: [] }, look('flow', true), cwd),
    ]) {
      expect(reply).toContain('ANSWER: blocked');
      expect(reply).not.toContain('pass\n');
    }
    expect(reviewReply(null, look('job'), cwd)).toContain('STATUS: blocked');
  });

  it('says who looked, and gives antctl’s own text to a tool with no reviewer', () => {
    expect(reviewLine('Codex', codex.reviewer())).toBe(
      "Reviewed by: Codex's built-in codex exec review.",
    );
    expect(reviewLine('OpenCode', null)).toContain("antctl's review text");
    const ask = reviewAsk({
      reviewer: null,
      file: 'c.diff',
      empty: false,
      effort: undefined,
      form: 'flow',
    });
    expect(ask).toContain('unified diff in the file c.diff');
    expect(ask).toContain('No findings.');
    expect(saying('SUMMARY: fine', look('job'))).toBe('SUMMARY: Reviewed by: x. fine');
    expect(saying('fine', look('flow'))).toBe('Reviewed by: x.\n\nfine');
  });
});
