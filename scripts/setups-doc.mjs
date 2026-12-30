// Writes docs/setups.md, the user docs' page about the ready setups, from the built setups in
// dist/examples/setups/ (run `pnpm build` first), so nothing about a setup is written twice.
// With --check it writes nothing and exits 1 when the page differs from what it would write.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { readSetups } = await import(new URL('../dist/setups/read.js', import.meta.url).href);
const { replacePlaceholders } = await import(
  new URL('../dist/setups/placeholders.js', import.meta.url).href
);
const { COMMAND, PRODUCT_NAME } = await import(new URL('../dist/name.js', import.meta.url).href);

/** The guide that says more about each setup, from docs/. */
const GUIDES = {
  'second-opinion': 'guides/review-with-another-model.md',
  'nightly-check': 'guides/nightly-agent.md',
  reviewer: 'guides/reusable-agents.md',
  'parallel-agents': 'guides/parallel-agents.md',
  'plan-build-review': 'flows.md',
};

function needs({ vendors = 1, git }) {
  const all = [];
  if (vendors > 1) all.push(`models from ${vendors} vendors`);
  if (git) all.push('a project in git');
  return all.length === 0 ? 'one model, nothing else' : all.join(' and ');
}

function section({ name, description, setup }) {
  const models = Object.entries(setup.models).map(([slot, model]) => {
    const other = model.other_vendor_than;
    const vendor = other === undefined ? '' : ` of another vendor than ${other}`;
    return `- ${slot}: a ${model.tier} model${vendor}, ${model.for}`;
  });
  const blanks = Object.entries(setup.blanks).map(([blank, one]) => {
    const fallback = one.default === undefined ? '' : ` (default: \`${one.default}\`)`;
    return `- ${blank}: ${one.ask}${fallback}`;
  });
  // Each part under its own name.
  const named = replacePlaceholders(setup.start, (one, written) => one.of ?? written);
  const start = `\`${named}\``;
  const asked = Object.entries(setup.blanks)
    .filter(([, one]) => one.default === undefined)
    .map(([blank]) => ` --set ${blank}="<text>"`);
  const guide = GUIDES[name];
  if (guide !== undefined && !existsSync(new URL(`../docs/${guide}`, import.meta.url))) {
    throw new Error(`docs/${guide}, the guide of the setup ${name}, isn't there`);
  }
  return [
    `## ${name}`,
    `${description}.`,
    `**Fits:** ${setup.fits}`,
    `**Needs:** ${needs(setup.needs)}.`,
    '**Models:**',
    models.join('\n'),
    ...(blanks.length === 0 ? [] : ['**Asks:**', blanks.join('\n')]),
    `**Use it:** \`${COMMAND} setups use ${name}${asked.join('')}\`. Then start it:`,
    start,
    // Angle brackets would be read as HTML.
    ...(setup.note === undefined ? [] : [`${setup.note.replaceAll('<', '\\<')}.`]),
    ...(setup.used === undefined ? [] : [`**A real run used:** ${setup.used}`]),
    ...(guide === undefined ? [] : [`More in [the guide](${guide}).`]),
  ].join('\n\n');
}

const setups = await readSetups(fileURLToPath(new URL('../dist/examples/setups', import.meta.url)));
const page = `${[
  '<!-- Generated from examples/setups/ by scripts/setups-doc.mjs: change those, not this file. -->',
  '# Ready setups',
  `A setup is a ready way to work with ${PRODUCT_NAME}: a flow or an agent, with the models it asks for. Each one says when it fits and what it needs. Nothing is active until you pick one, and what it makes is then yours to change.`,
  [
    '```sh',
    `${COMMAND} setups                # the list`,
    `${COMMAND} setups show <name>    # what one would make`,
    `${COMMAND} setups use <name>     # set it up`,
    '```',
  ].join('\n'),
  'Options of `show` and `use`:',
  [
    '- `--model <slot>=<model>` picks the model for one of its slots.',
    '- `--set <blank>=<text>` answers one of its questions.',
    '- `--name <part>=<name>` gives a part another name.',
  ].join('\n'),
  `${PRODUCT_NAME} picks models whose plan isn't used up, a used-up one only when no other fits. \`show\` and \`use\` say how full each model's plan is.`,
  `To have one finished job reviewed you need no setup: \`${COMMAND} second-opinion <task>\` ([the guide](${GUIDES['second-opinion']}#for-one-job)).`,
  ...setups.map(section),
].join('\n\n')}\n`;

const file = new URL('../docs/setups.md', import.meta.url);
if (process.argv.includes('--check')) {
  // A checkout may have turned the line endings; only the text counts.
  const now = existsSync(file) ? readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : '';
  if (now !== page) {
    console.error('docs/setups.md is out of date: node scripts/setups-doc.mjs');
    process.exit(1);
  }
} else {
  writeFileSync(file, page);
}
