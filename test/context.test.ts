// P05 phase 10: the start-up context (FR-01.05, FR-01.09–FR-01.11, FR-01.14, FR-02.01, FR-02.09,
// FR-08.25, FR-15.06; ADR-0008 points 1–3 and 8, ADR-0018 point 3, ADR-0020): the five layers in
// order with the precedence statement first, each file's layer, author class and date; knowledge,
// lessons and procedures listed and not loaded (FR-01.12); the repo's own instruction files once, lessons of a restricted project hidden from
// other vendors, and each adapter turning its tool's own loading of instruction files off.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import {
  PRECEDENCE,
  buildContext,
  declaredInstructionFiles,
  repoInstructionFiles,
  type ContextRequest,
  type StartupContext,
} from '../src/context/build.js';
import { recordFolder } from '../src/history/recorder.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { instructionFilesOf, readManifest } from '../src/mods/manifest.js';
import { BUILT_IN_DIR } from '../src/mods/loader.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import { toolFindings } from '../src/cli/doctor.js';
import { tempDir } from './helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
`;

const ANTHROPIC = { name: 'claude-code/haiku', vendor: 'anthropic' };
const OPENAI = { name: 'codex/gpt-6-luna', vendor: 'openai' };

async function ok(home: string, argv: string[]): Promise<void> {
  const result = await cli(home, argv);
  expect(result.code, result.stderr).toBe(0);
}

function put(root: string, file: string, text: string | Buffer): void {
  const abs = path.join(root, ...file.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

/** A repo with its own instruction files: AGENTS.md at the root, more in `sub/`. */
function repo(): { root: string; work: string } {
  const root = path.join(tempDir(), 'repo');
  mkdirSync(path.join(root, '.git'), { recursive: true });
  put(root, 'AGENTS.md', 'REPO-AGENTS\n');
  put(root, 'sub/CLAUDE.md', 'REPO-SUB-CLAUDE\n');
  // The same text again in a subfolder: loaded once.
  put(root, 'sub/AGENTS.md', 'REPO-AGENTS\n');
  put(root, 'other/GEMINI.md', 'REPO-OTHER\n');
  return { root, work: path.join(root, 'sub') };
}

/**
 * A folder with persons ana (hired into web and api) and bo (hired into web), projects web (at a
 * repo) and api, and a file with a marker word in every layer.
 */
async function fleet(): Promise<{ home: string; repo: { root: string; work: string } }> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  const code = repo();
  await ok(home, ['project', 'add', 'web', code.root]);
  await ok(home, ['project', 'add', 'api', projectFolder(home, 'api')]);
  await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku', '--project', 'web']);
  await ok(home, ['create', 'person', 'bo', '--lane', 'claude-code/haiku', '--project', 'web']);
  put(home, 'persons/ana/person.md', 'ANA-PERSON\n');
  put(home, 'persons/ana/rules.md', 'ANA-RULES\n');
  put(home, 'persons/ana/knowledge/b.md', 'ANA-KNOW\n');
  put(home, 'persons/ana/memory/a.md', 'ANA-MEM\n');
  put(home, 'persons/ana/knowledge/pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  put(home, 'persons/ana/flows/deploy.md', '\nDeploy the site\nANA-FLOW-STEPS\n');
  put(home, 'persons/ana/projects/web/rules.md', 'ANA-WEB-RULES\n');
  put(home, 'persons/ana/projects/web/knowledge/x.md', 'ANA-WEB-KNOW\n');
  put(home, 'persons/ana/projects/api/knowledge/y.md', 'ANA-API-KNOW\n');
  put(home, 'persons/bo/knowledge/k.md', 'BO-KNOW\n');
  put(home, 'team/knowledge/t.md', 'TEAM-KNOW\n');
  put(home, 'team/projects/web/rules.md', 'WEB-RULES\n');
  put(home, 'team/projects/web/knowledge/k.md', 'WEB-KNOW\n');
  put(home, 'team/projects/web/docs/d.md', 'WEB-DOCS\n');
  put(home, 'team/projects/web/setup.toml', '# WEB-SETUP\n');
  put(home, 'team/projects/web/mods/abilities/x/notes.md', 'WEB-MODS\n');
  put(home, 'team/projects/api/rules.md', 'API-RULES\n');
  return { home, repo: code };
}

async function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

async function build(
  home: string,
  request: Omit<ContextRequest, 'home' | 'instructionFiles' | 'brief' | 'lane'> &
    Partial<Pick<ContextRequest, 'lane'>>,
): Promise<StartupContext> {
  const ledger = await core(home);
  try {
    return await buildContext(ledger, {
      home,
      brief: 'THE-BRIEF',
      lane: ANTHROPIC,
      instructionFiles: await declaredInstructionFiles(new PartsLoader({ home })),
      ...request,
    });
  } finally {
    await ledger.close();
  }
}

/** True when `markers` appear in `text` in this order. */
function inOrder(text: string, markers: string[]): boolean {
  const at = markers.map((marker) => text.indexOf(marker));
  return at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]!));
}

describe('the layers (FR-01.10, FR-15.06, FR-01.14, NFR-17)', () => {
  it('loads the rules in order, precedence first, lists the rest, the repo files once', async () => {
    const { home, repo: code } = await fleet();
    const context = await build(home, {
      agent: { kind: 'person', name: 'ana' },
      project: 'web',
      repo: code,
    });
    const { text } = context;
    expect(
      inOrder(text, [
        'When these files disagree',
        '## Layer 1: the person (ana)',
        'ANA-PERSON',
        'ANA-RULES',
        '## Layer 3: the project (web)',
        'WEB-RULES',
        'REPO-AGENTS',
        'REPO-SUB-CLAUDE',
        '## Layer 4: the person in the project (ana in web)',
        'ANA-WEB-RULES',
        '## What you can open',
        '## Layer 5: the brief',
        'THE-BRIEF',
      ]),
    ).toBe(true);
    expect(text).toContain(PRECEDENCE);
    // The rest is a line each: the project's first, then the procedures, then the others.
    const lines = text.split('\n').filter((line) => /^- \S+\.md: /.test(line));
    expect(lines).toHaveLength(6);
    expect(lines.slice(0, 2).sort()).toEqual([
      '- persons/ana/projects/web/knowledge/x.md: ANA-WEB-KNOW',
      '- team/projects/web/knowledge/k.md: WEB-KNOW',
    ]);
    expect(lines[2]).toBe('- persons/ana/flows/deploy.md: Deploy the site (procedure)');
    expect(lines.slice(3).sort()).toEqual([
      '- persons/ana/knowledge/b.md: ANA-KNOW',
      '- persons/ana/memory/a.md: ANA-MEM',
      '- team/knowledge/t.md: TEAM-KNOW',
    ]);
    expect(context.files.some((file) => /knowledge|memory|flows/.test(file.path))).toBe(false);
    // A flow is listed, not loaded whole; a file that isn't UTF-8 text is named as left out.
    expect(text).not.toContain('ANA-FLOW-STEPS');
    expect(context.notes).toContainEqual(
      expect.objectContaining({ path: 'persons/ana/flows/deploy.md', title: 'Deploy the site' }),
    );
    expect(context.leftOut).toContainEqual({
      layer: 1,
      path: 'persons/ana/knowledge/pic.png',
      why: "it isn't a UTF-8 text file",
    });
    // The repo's AGENTS.md once, though sub/ repeats it; a folder off the path isn't read.
    expect(text.split('REPO-AGENTS').length - 1).toBe(1);
    expect(text).not.toContain('REPO-OTHER');
    expect(context.leftOut).toContainEqual({
      layer: 3,
      path: 'sub/AGENTS.md',
      why: 'the same text is loaded already',
    });
    // FR-15.06: only rules.md, knowledge/ and the repo's instruction files of the project.
    for (const marker of ['WEB-DOCS', 'WEB-SETUP', 'WEB-MODS', 'API-RULES', 'ANA-API-KNOW']) {
      expect(text, marker).not.toContain(marker);
    }
    expect(context.files.filter((f) => f.from === 'repo')).toMatchObject([
      { layer: 3, path: 'AGENTS.md', author: 'repo' },
      { layer: 3, path: 'sub/CLAUDE.md', author: 'repo' },
    ]);
    expect(text).toMatch(/### the repo's AGENTS\.md \(the repo's, \d{4}-\d\d-\d\d\)/);
    expect(context.files.every((f) => /^[0-9a-f]{64}$/.test(f.hash))).toBe(true);
    expect(context.size).toEqual({ chars: text.length, tokens: Math.ceil(text.length / 4) });
  });

  it('a task with no project loads layer 1 and the brief, and lists its own and the team', async () => {
    const { home, repo: code } = await fleet();
    const { text } = await build(home, { agent: { kind: 'person', name: 'ana' }, repo: code });
    expect(inOrder(text, ['ANA-PERSON', 'TEAM-KNOW', 'THE-BRIEF'])).toBe(true);
    for (const marker of ['## Layer 3', '## Layer 4', 'WEB-RULES', 'REPO-AGENTS', 'ANA-WEB']) {
      expect(text, marker).not.toContain(marker);
    }
  });

  it('reads the repo files from the root down to the working folder, by the declared names', () => {
    const code = repo();
    expect(repoInstructionFiles(code, ['AGENTS.md', 'CLAUDE.md']).map((f) => f.path)).toEqual([
      'AGENTS.md',
      'sub/AGENTS.md',
      'sub/CLAUDE.md',
    ]);
    expect(repoInstructionFiles(code, ['GEMINI.md'])).toEqual([]);
    expect(
      repoInstructionFiles({ root: code.root, work: code.root }, ['AGENTS.md']).map((f) => f.path),
    ).toEqual(['AGENTS.md']);
  });
});

describe('who gets which layer (FR-01.05, FR-02.01, FR-01.09)', () => {
  it('one person in two projects gets each one only in its own work', async () => {
    const { home } = await fleet();
    await ok(home, ['create', 'person', 'cy', '--lane', 'claude-code/haiku', '--project', 'api']);
    // Hire ana into api too: its folder appears, as hiring writes it.
    put(home, 'persons/ana/projects/api/rules.md', 'ANA-API-RULES\n');
    const api = (await build(home, { agent: { kind: 'person', name: 'ana' }, project: 'api' }))
      .text;
    expect(inOrder(api, ['API-RULES', 'ANA-API-RULES', 'ANA-API-KNOW', 'ANA-KNOW'])).toBe(true);
    for (const marker of ['WEB-RULES', 'WEB-KNOW', 'ANA-WEB']) {
      expect(api, marker).not.toContain(marker);
    }
  });

  it('each knowledge layer reaches exactly the agents it applies to', async () => {
    const { home } = await fleet();
    const bo = (await build(home, { agent: { kind: 'person', name: 'bo' }, project: 'web' })).text;
    // bo gets the team's and the project's knowledge, never ana's own or ana's per-project files.
    expect(inOrder(bo, ['WEB-RULES', 'WEB-KNOW', 'BO-KNOW', 'THE-BRIEF'])).toBe(true);
    expect(inOrder(bo, ['WEB-KNOW', 'TEAM-KNOW', 'THE-BRIEF'])).toBe(true);
    for (const marker of ['ANA-KNOW', 'ANA-MEM', 'ANA-RULES', 'ANA-WEB']) {
      expect(bo, marker).not.toContain(marker);
    }
    const ana = (await build(home, { agent: { kind: 'person', name: 'ana' }, project: 'web' }))
      .text;
    expect(ana).not.toContain('BO-KNOW');
    expect(ana).toContain('ANA-WEB-KNOW');
  });

  it("a process gets its flow and the brief; running as a person, that person's layers too", async () => {
    const { home } = await fleet();
    const files = path.join(tempDir(), 'flow');
    put(files, 'process.md', 'TIDY-FLOW\n');
    const process = (name: string, extra: string[]) =>
      ok(home, [
        'create',
        'process',
        name,
        '--report-to',
        'you',
        '--files',
        files,
        '--messages',
        '--lane',
        'claude-code/haiku',
        ...extra,
      ]);
    await process('tidy', ['--as', 'ana']);
    await process('sweep', []);
    const as = (await build(home, { agent: { kind: 'process', name: 'tidy' } })).text;
    expect(as).toMatch(/You are the process tidy, running as the person ana\./);
    for (const listed of ['ANA-KNOW', 'ANA-MEM', 'TEAM-KNOW']) {
      expect(inOrder(as, ['ANA-PERSON', listed, 'TIDY-FLOW', 'THE-BRIEF']), listed).toBe(true);
    }
    const alone = (await build(home, { agent: { kind: 'process', name: 'sweep' } })).text;
    expect(inOrder(alone, ['TIDY-FLOW', 'THE-BRIEF'])).toBe(true);
    for (const marker of ['ANA-', 'TEAM-KNOW']) expect(alone, marker).not.toContain(marker);
  });

  it('a bare lane gets the rules of where it works and the brief, and no list', async () => {
    const { home, repo: code } = await fleet();
    const bare = await build(home, { agent: { kind: 'bare' }, project: 'web', repo: code });
    expect(bare.text).toContain('THE-BRIEF');
    expect(bare.files.map((file) => file.path)).toEqual([
      'team/projects/web/rules.md',
      'AGENTS.md',
      'sub/CLAUDE.md',
    ]);
    expect(bare.notes).toEqual([]);
    for (const marker of ['ANA-', 'TEAM-', 'WEB-KNOW', 'What you can open']) {
      expect(bare.text, marker).not.toContain(marker);
    }
  });
});

describe('precedence and authors (FR-01.11)', () => {
  it('marks a hand-edited rules.md as your text and a run-written lesson as learned, with dates', async () => {
    const { home } = await fleet();
    const ledger = await core(home);
    try {
      await recordFolder(ledger, home);
      const run = await ledger.startRun({
        kind: 'wake',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: 'person:ana',
      });
      put(home, 'persons/ana/memory/lesson.md', 'ANA-LESSON\n');
      await ledger.append({
        type: 'run.turn',
        body: {
          run: run.id,
          turn: 1,
          started_at: new Date(Date.now() - 1000).toISOString(),
          ms: 1000,
          actions: 1,
          writes: ['persons/ana/memory/lesson.md'],
          refusals: [],
        },
      });
      await recordFolder(ledger, home);
      await ledger.endRun(run.id, { reason: 'report' });
      // A run that ended in the millisecond of the next look still counts as live then.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await recordFolder(ledger, home);
    } finally {
      await ledger.close();
    }
    put(home, 'persons/ana/rules.md', 'ANA-RULES, by hand\n');
    const context = await build(home, { agent: { kind: 'person', name: 'ana' } });
    const today = new Date().toISOString().slice(0, 10);
    expect(context.text).toContain(`### persons/ana/rules.md (your owner's text, ${today})`);
    expect(context.text).toContain(`- persons/ana/memory/lesson.md: ANA-LESSON (learned ${today})`);
    expect(context.notes.find((f) => f.path === 'persons/ana/memory/lesson.md')?.author).toBe(
      'learned',
    );
    expect(context.text.indexOf(PRECEDENCE)).toBeLessThan(context.text.indexOf('ANA-PERSON'));
  });
});

describe('lessons of a restricted project (FR-02.09, ADR-0018 point 3)', () => {
  it('are left out of every layer on a lane whose vendor the project leaves out', async () => {
    const { home } = await fleet();
    await ok(home, ['project', 'add', 'secret', projectFolder(home, 'secret')]);
    await ok(home, ['limit', 'set', 'secret', 'allowed_vendors', 'anthropic']);
    const tagged = (marker: string) => `+++\nproject = "secret"\n+++\n${marker}\n`;
    put(home, 'persons/ana/memory/s.md', tagged('SECRET-MEM'));
    put(home, 'team/knowledge/s.md', tagged('SECRET-TEAM'));
    put(home, 'team/projects/web/knowledge/s.md', tagged('SECRET-WEB'));
    put(home, 'persons/ana/projects/web/s.md', tagged('SECRET-ANA-WEB'));
    const markers = ['SECRET-MEM', 'SECRET-TEAM', 'SECRET-WEB', 'SECRET-ANA-WEB'];
    const agent = { kind: 'person', name: 'ana' } as const;
    const other = await build(home, { agent, project: 'web', lane: OPENAI });
    for (const marker of markers) expect(other.text, marker).not.toContain(marker);
    expect(other.leftOut.filter((one) => /hidden for project secret/.test(one.why))).toHaveLength(
      4,
    );
    expect(other.text).toContain('ANA-MEM');
    const allowed = await build(home, { agent, project: 'web', lane: ANTHROPIC });
    for (const marker of markers) expect(allowed.text, marker).toContain(marker);
  });
});

describe("tools don't load a repo's instruction files themselves (FR-08.25, FR-01.14)", () => {
  const RUN = {
    run: 'r1',
    task: 't1',
    kind: 'task',
    lane: 'x/y',
    model: 'm',
    dir: 'C:\\fleet\\runs\\t1',
    cwd: 'C:\\repo',
    context: 'C:\\fleet\\runs\\t1\\context.md',
    contextText: 'CONTEXT',
    prompt: 'BRIEF',
    uuid: '00000000-0000-4000-8000-000000000000',
    turn: 1,
    platform: 'win32',
  };

  it("each adapter's start and resume arguments turn its tool's loading off", () => {
    const pair = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
    for (const command of [claude.startCommand(RUN), claude.resumeCommand(RUN, 's', 'm')]) {
      expect(pair(command.args, '--setting-sources')).toBe('');
    }
    for (const command of [codex.startCommand(RUN), codex.resumeCommand(RUN, 's', 'm')]) {
      expect(command.args.join(' ')).toContain('-c project_doc_max_bytes=0');
    }
    for (const command of [opencode.startCommand(RUN), opencode.resumeCommand(RUN, 's', 'm')]) {
      expect(command.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    }
    expect(antigravity.startCommand(RUN).args.join(' ')).not.toMatch(/AGENTS|GEMINI/);
  });

  it("every built-in adapter declares its names; the one that can't skip them says so in doctor", async () => {
    const names: Record<string, { names: string[]; skipped: boolean }> = {};
    for (const tool of ['claude-code', 'codex', 'opencode', 'antigravity']) {
      const manifest = await readManifest(path.join(BUILT_IN_DIR, 'adapters', tool), 'adapter');
      names[tool] = instructionFilesOf(manifest);
    }
    expect(names).toEqual({
      'claude-code': { names: ['CLAUDE.md'], skipped: true },
      codex: { names: ['AGENTS.md'], skipped: true },
      opencode: { names: ['AGENTS.md'], skipped: true },
      antigravity: { names: ['AGENTS.md', 'GEMINI.md'], skipped: false },
    });
    const home = await folder();
    expect(await declaredInstructionFiles(new PartsLoader({ home }))).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
    ]);
    const findings = toolFindings([
      {
        tool: 'antigravity',
        label: 'Antigravity CLI',
        source: 'built-in',
        status: 'ready',
        models: [],
        pools: [],
        ms: 1,
        loadsInstructionFiles: ['AGENTS.md', 'GEMINI.md'],
      },
    ]);
    expect(findings).toContainEqual(
      expect.objectContaining({
        level: 'note',
        message: expect.stringMatching(
          /Antigravity CLI loads a repo's AGENTS\.md and GEMINI\.md itself/,
        ),
      }),
    );
  });
});
