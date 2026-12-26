import js from '@eslint/js';
import globals from 'globals';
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
