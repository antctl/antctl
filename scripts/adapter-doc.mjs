// Writes the tables of docs/guides/add-your-own-agent-tool.md, between its two marker lines, from
// the built adapter contract (run `pnpm build` first), so a function or a key is described once.
// The text around the markers is written by hand. With --check it writes nothing and exits 1 when
// the page differs from what it would write.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const load = (file) => import(new URL(`../dist/${file}`, import.meta.url).href);
const contract = await load('adapters/contract.js');
const { ADAPTER_KEYS } = await load('mods/manifest.js');
const { COMMAND } = await load('name.js');

const PAGE = 'docs/guides/add-your-own-agent-tool.md';
const START = '<!-- tables: made by scripts/adapter-doc.mjs, do not change by hand -->';
const END = '<!-- end of the tables -->';

/** Functions of the contract that antctl itself never calls, so writing one has no effect. */
const UNUSED = ['abilityConfig', 'sessionRecord', 'sessionUsage', 'finalText', 'trustFolder'];

/** What each function returns, as the schema the result is checked against. */
const RETURNS = {
  detect: 'DetectPlanSchema',
  parseDetect: 'DetectResultSchema',
  supports: 'SupportsSchema',
  testModel: 'TestModelSchema',
  startCommand: 'TurnCommandSchema',
  resumeCommand: 'TurnCommandSchema',
  sessionCheck: 'SessionCheckSchema',
  interactiveCommand: 'InteractiveCommandSchema',
  ownSetup: 'OwnPlacesSchema',
  reviewer: 'ReviewerSchema',
  reviewResult: 'ReviewResultSchema',
  permissionFlags: 'PermissionFlagsSchema',
  askFlags: 'AskFlagsSchema',
  trim: 'TrimSchema',
  parseTurn: 'ParsedTurnSchema',
  parseReport: 'ReportTextSchema',
  afterTurn: 'ToolStepsSchema',
  parseUsage: 'UsageSchema',
  isLimitError: 'LimitSchema',
  quotaCheck: 'ToolStepsSchema',
  parseQuota: 'WindowSharesSchema',
  cleanup: 'ToolStepsSchema',
  userFiles: 'UserFilesSchema',
  historySource: 'HistorySourceSchema',
  parseSession: 'ParsedSessionSchema',
};

/** A schema as a short type, two spaces deeper for each object inside. */
function typeOf(schema, indent = '') {
  const inner = (one) => typeOf(one, indent);
  switch (schema.type) {
    case 'string':
    case 'number':
    case 'boolean':
      return schema.type;
    case 'literal':
      return JSON.stringify(schema.literal);
    case 'picklist':
      return schema.options.map((one) => JSON.stringify(one)).join(' | ');
    case 'nullable':
      return `${inner(schema.wrapped)} | null`;
    case 'optional':
      return inner(schema.wrapped);
    case 'union':
    case 'variant':
      return schema.options.map(inner).join(' | ');
    case 'array': {
      const item = inner(schema.item);
      const several =
        ['union', 'variant', 'nullable'].includes(schema.item.type) ||
        (schema.item.type === 'picklist' && schema.item.options.length > 1);
      return several ? `(${item})[]` : `${item}[]`;
    }
    case 'record':
      return `{ [name]: ${inner(schema.value)} }`;
    case 'object':
    case 'loose_object':
    case 'strict_object': {
      const deeper = `${indent}  `;
      const fields = Object.entries(schema.entries).map(
        ([key, one]) =>
          `${deeper}${key}${one.type === 'optional' ? '?' : ''}: ${typeOf(one, deeper)}`,
      );
      return `{\n${fields.join('\n')}\n${indent}}`;
    }
    default:
      throw new Error(`adapter-doc can't write a "${schema.type}" schema`);
  }
}

const cell = (text) => text.replaceAll('|', '\\|').replaceAll('<', '\\<');
const table = (head, rows) =>
  [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');

const functions = Object.entries(contract.ADAPTER_FUNCTIONS).filter(
  ([name]) => !UNUSED.includes(name),
);
for (const [name] of functions) {
  if (!RETURNS[name]) throw new Error(`adapter-doc doesn't know what ${name} returns`);
}

const tables = [
  '### The functions',
  table(
    ['Function', 'Needed', 'Takes', 'Returns', 'Without it'],
    functions.map(([name, one]) => [
      `\`${name}\``,
      contract.REQUIRED_FUNCTIONS.includes(name) ? 'yes' : 'no',
      cell(one.takes || 'nothing'),
      cell(one.returns),
      cell(one.without ?? ''),
    ]),
  ),
  `\`${COMMAND} check --tool\` and \`${COMMAND} doctor\` name these when they are missing: ${contract.MOST_MISSED.map((name) => `\`${name}\``).join(', ')}.`,
  '### The `[adapter]` keys of `adapter.toml`',
  'A key that starts with `session.` goes in the `[adapter.session]` table.',
  table(
    ['Key', 'Needed', 'What it means'],
    Object.entries(ADAPTER_KEYS).map(([key, one]) => [
      `\`${key}\``,
      one.required ? (key.startsWith('session.') ? 'yes, in its table' : 'yes') : 'no',
      cell(one.meaning),
    ]),
  ),
  '### What each function returns',
  'The result is checked against this shape before it is used. `?` marks a field you may leave out.',
  '```text\n' +
    functions.map(([name]) => `${name}: ${typeOf(contract[RETURNS[name]])}`).join('\n\n') +
    '\n```',
].join('\n\n');

const file = new URL(`../${PAGE}`, import.meta.url);
// A checkout may have turned the line endings; only the text counts.
const now = existsSync(file) ? readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : '';
const [before, rest] = now.split(START);
const after = rest?.split(END)[1];
if (after === undefined) {
  console.error(`${PAGE} lacks its two marker lines for the tables`);
  process.exit(1);
}
const page = `${before}${START}\n\n${tables}\n\n${END}${after}`;
if (process.argv.includes('--check')) {
  if (now !== page) {
    console.error(`${PAGE} is out of date: node scripts/adapter-doc.mjs`);
    process.exit(1);
  }
} else {
  writeFileSync(file, page);
}
