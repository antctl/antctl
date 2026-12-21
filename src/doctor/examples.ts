// Doctor's lines on examples and copied parts (FR-16.02, FR-16.07; P11 Phase 8): each example in
// the app whose manifest doesn't load, and each part in your colony or a project's `mods/` that
// clashes with another example's over a global name, so both fail to load.
import path from 'node:path';
import { readExamples, subfolders } from '../example/manifest.js';
import { EXAMPLES_DIR } from '../example/index.js';
import { KIND_FOLDERS, kindOfFolder } from '../mods/kinds.js';
import { layerClashes } from '../mods/loader.js';
import type { Finding } from './doctor.js';

/** One line for the examples that load, one warning for each that doesn't. */
export async function checkExamples(dir: string = EXAMPLES_DIR): Promise<Finding[]> {
  const { examples, packs } = await readExamples(dir);
  const bad = [
    ...packs.filter((pack) => pack.problems.length > 0),
    ...examples.filter((example) => example.problems.length > 0),
  ];
  const findings: Finding[] = bad.map((one) => ({
    check: 'examples',
    level: 'warning',
    message: `example ${one.name} doesn't load: ${one.problems.join('; ')}`,
    fix: `it's left out of the examples index; the app's examples/ folder (${one.folder}) needs the fix`,
  }));
  const good = examples.length - bad.filter((one) => examples.includes(one as never)).length;
  findings.unshift({
    check: 'examples',
    level: 'ok',
    message:
      examples.length === 0
        ? 'no examples are installed with this app'
        : `${good} of ${examples.length} example(s) load`,
  });
  return findings;
}

/** A problem for each part of yours or a project's that clashes over a global name (FR-16.07). */
export async function checkClashes(home: string): Promise<Finding[]> {
  const bases = [
    home,
    ...subfolders(path.join(home, 'team', 'projects')).map((project) =>
      path.join(home, 'team', 'projects', project, 'mods'),
    ),
  ];
  const findings: Finding[] = [];
  for (const base of bases) {
    for (const [dir, why] of await layerClashes(base)) {
      const kind = kindOfFolder(path.basename(path.dirname(dir)));
      const where = path.relative(home, dir).split(path.sep).join('/');
      findings.push({
        check: 'mods',
        level: 'problem',
        message: `${kind ? `${kind}/` : ''}${path.basename(dir)} (${where}) doesn't load: ${why}`,
        fix: `remove one of them from ${kind ? KIND_FOLDERS[kind] : 'its folder'}/, or rename the global name it registers`,
      });
    }
  }
  return findings;
}
