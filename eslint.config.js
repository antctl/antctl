import { readdirSync, readFileSync } from 'node:fs';
import js from '@eslint/js';
import globals from 'globals';
import { parse } from 'smol-toml';
import tseslint from 'typescript-eslint';

// Only src/ledger/ may use node:sqlite (ADR-0028). Static imports are caught by no-restricted-imports;
// dynamic import() and require() by the selectors below.
const sqliteImport = {
  paths: [
    {
      name: 'node:sqlite',
      message: 'Only src/ledger/ may use node:sqlite (ADR-0028).',
    },
  ],
};
const sqliteSyntax = [
  {
    selector: "ImportExpression[source.value='node:sqlite']",
    message: 'Only src/ledger/ may use node:sqlite (ADR-0028).',
  },
  {
    selector: "CallExpression[callee.name='require'][arguments.0.value='node:sqlite']",
    message: 'Only src/ledger/ may use node:sqlite (ADR-0028).',
  },
];

// Never spawn through a shell (ADR-0003): no `shell` option at all, and no exec/execSync, which
// always use one.
const shellImport = {
  paths: [
    {
      name: 'node:child_process',
      importNames: ['exec', 'execSync'],
      message: 'exec and execSync run through a shell; use execFile or spawn (ADR-0003).',
    },
    {
      name: 'child_process',
      message: 'Import node:child_process instead.',
    },
  ],
};
const shellSyntax = [
  {
    selector: "Property[key.name='shell']",
    message: 'Never spawn through a shell (ADR-0003): pass the program and an argument array.',
  },
];

// What can lose work is written only in the files listed here: deleting files, `git add --all`,
// `git merge` and `git reset`, and `git worktree remove`. A new one elsewhere fails the check; see
// that it keeps what isn't antctl's own, then list the file.
const forbid = (message, selectors) => ({
  meta: { schema: [] },
  create: (context) =>
    Object.fromEntries(
      selectors.map((selector) => [selector, (node) => context.report({ node, message })]),
    ),
});
const DELETE = '/^(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync)$/';
const GIT_CALL = 'CallExpression[callee.name=/^(git|gitOut|gitRun)$/]';
const keepWork = {
  rules: {
    delete: forbid('Deletes files: list this file in eslint.config.js if that loses no work.', [
      `ImportDeclaration[source.value=/^(node:)?fs(.promises)?$/] > ImportSpecifier[imported.name=${DELETE}]`,
      `CallExpression > MemberExpression.callee[property.name=${DELETE}]`,
    ]),
    'add-all': forbid('`git add --all` goes through src/worktrees/save.ts (addAll).', [
      "ArrayExpression:has(> Literal[value='add']):has(> Literal[value=/^(--all|-A)$/])",
    ]),
    'merge-reset': forbid('`git merge` and `git reset` can write over work.', [
      `${GIT_CALL} Literal[value=/^(merge|reset)$/]`,
      'ArrayExpression:has(> Literal[value=/^(merge|reset)$/]):has(> Literal[value=/^--/])',
    ]),
    'worktree-remove': forbid('A copy goes through removeWorktree, which keeps unsaved work.', [
      "ArrayExpression:has(> Literal[value='worktree']):has(> Literal[value='remove'])",
    ]),
  },
};
const DELETES = [
  'src/agents/person-projects.ts',
  'src/browser/copies.ts',
  'src/browser/driver.ts',
  'src/cli/create.ts',
  'src/cli/history.ts',
  'src/cli/review.ts',
  'src/daemon/daemon-file.ts',
  'src/daemon/kept-checks.ts',
  'src/disk/cleanup.ts',
  'src/doctor/doctor.ts',
  'src/files/write.ts',
  'src/fleets/apply.ts',
  'src/flows/cmd.ts',
  'src/history/store.ts',
  'src/ledger/backups.ts',
  'src/ledger/ledger.ts',
  'src/lessons/add.ts',
  'src/lessons/propose.ts',
  'src/lessons/review.ts',
  'src/merge/merge.ts',
  'src/pipe/server.ts',
  'src/quota/check-turn.ts',
  'src/runs/bare.ts',
  'src/runs/check-before.ts',
  'src/runs/command.ts',
  'src/runs/doing.ts',
  'src/runs/folder.ts',
  'src/runs/prune.ts',
  'src/runs/session-files.ts',
  'src/runs/start.ts',
  'src/runtime/herdr/runtime.ts',
  'src/ui/hidden.ts',
  'src/ui/presence.ts',
  'src/worktrees/aside.ts',
  'src/worktrees/copies.ts',
  'src/worktrees/deps.ts',
  'src/worktrees/save.ts',
  'src/worktrees/worktrees.ts',
];
const MERGES = ['src/merge/merge.ts', 'src/worktrees/aside.ts', 'src/worktrees/copies.ts'];

// The core keeps no list of agent tools: what it needs of one comes from its adapter. The names,
// session names and labels of the shipped tools, read from their manifests, so a new one is covered.
const adapters = new URL('src/parts/adapters/', import.meta.url);
const toolNames = readdirSync(adapters, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    const manifest = new URL(`${entry.name}/adapter.toml`, adapters);
    // The build fills in the {{…}} words; here any word does.
    const source = readFileSync(manifest, 'utf8').replace(/\{\{\w+\}\}/g, 'x');
    const { name, adapter } = parse(source);
    return [name, adapter.tool, adapter.short, adapter.session?.name].filter(Boolean);
  });
// A selector's regex can't hold a slash, so the trailing one is written as its code.
const TOOL_NAME = `/^(${[...new Set(toolNames)].join('|')})\\x2F?$/`;
const noToolNames = {
  rules: {
    'no-tool-name': forbid(
      "No agent tool's name in the core: read it from its adapter (src/adapters/facts.ts).",
      [
        `Literal[value=${TOOL_NAME}]`,
        `TemplateLiteral[expressions.length=0] > TemplateElement[value.cooked=${TOOL_NAME}]`,
        `Property[computed=false][key.name=${TOOL_NAME}]`,
      ],
    ),
  },
};

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'trials/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      'no-restricted-imports': ['error', { paths: [...sqliteImport.paths, ...shellImport.paths] }],
      'no-restricted-syntax': ['error', ...sqliteSyntax, ...shellSyntax],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/**'],
    plugins: { 'keep-work': keepWork },
    rules: {
      'keep-work/delete': 'error',
      'keep-work/add-all': 'error',
      'keep-work/merge-reset': 'error',
      'keep-work/worktree-remove': 'error',
    },
  },
  {
    files: ['src/**'],
    ignores: ['src/parts/adapters/**'],
    plugins: { adapters: noToolNames },
    rules: { 'adapters/no-tool-name': 'error' },
  },
  // similar.ts holds the built-in groups of lanes, named by their tools; outside.ts keeps the order
  // the tools' sessions are asked in.
  {
    files: ['src/lanes/similar.ts', 'src/sessions/outside.ts'],
    rules: { 'adapters/no-tool-name': 'off' },
  },
  { files: DELETES, rules: { 'keep-work/delete': 'off' } },
  { files: ['src/worktrees/save.ts'], rules: { 'keep-work/add-all': 'off' } },
  { files: MERGES, rules: { 'keep-work/merge-reset': 'off' } },
  {
    files: ['src/worktrees/worktrees.ts', 'src/merge/merge.ts'],
    rules: { 'keep-work/worktree-remove': 'off' },
  },
  {
    files: ['src/ledger/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: shellImport.paths }],
      'no-restricted-syntax': ['error', ...shellSyntax],
    },
  },
  // A flow script is given these words by antctl.
  {
    files: ['examples/flows/*.js'],
    languageOptions: {
      globals: {
        agent: 'readonly',
        open: 'readonly',
        cmd: 'readonly',
        ask: 'readonly',
        part: 'readonly',
        all: 'readonly',
        first: 'readonly',
        merge: 'readonly',
        group: 'readonly',
        log: 'readonly',
        input: 'readonly',
      },
    },
  },
);
