// Setup never comes from a project, nor goes into one (DESIGN A1 "Isolated", A8; FR-14.20, P39): a
// file of setup (a flow, a fleet, a plan, a lesson, a folder of content) is read only from the
// colony, the nest, the app itself or a temporary folder, and `fleet save` writes only there; any
// other path, a project folder above all, is refused with the way to give it through stdin.
import { tmpdir } from 'node:os';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { RefusedError } from '../errors.js';
import { nestDir } from '../home/home.js';
import { COMMAND } from '../name.js';
import { folderWithin } from '../sessions/outside.js';

/** What a setup path is checked against: the command's folder, its colony and environment. */
export interface SetupPlace {
  io: { cwd: string; env: NodeJS.ProcessEnv; homedir: string };
  home?: { dir: string };
}

/** The folders setup may come from or go to. */
export function setupRoots(place: SetupPlace): string[] {
  return [
    ...(place.home ? [place.home.dir] : []),
    nestDir(place.io.env, place.io.homedir, place.io.cwd),
    APP_DIR,
    tmpdir(),
  ];
}

/**
 * `given` resolved against the command's folder, when it's inside one of the setup folders; else
 * refused. `what` names the option for the message, e.g. `fleet apply -f`.
 */
export function setupPath(
  place: SetupPlace,
  given: string,
  what: string,
  direction: 'read' | 'write' = 'read',
): string {
  const abs = path.resolve(place.io.cwd, given);
  if (setupRoots(place).some((root) => folderWithin(abs, root))) return abs;
  const where = place.home ? `your colony (${place.home.dir})` : 'your colony';
  throw new RefusedError(
    direction === 'read'
      ? `${COMMAND} doesn't read its setup from ${abs}: setup comes only from ${where}, a temporary folder or stdin`
      : `${COMMAND} doesn't write its setup to ${abs}: it goes only into ${where}, a temporary folder or stdout`,
    {
      fix:
        direction === 'read'
          ? `give it through stdin with \`${what} -\`, or use the command's own options (\`${COMMAND} guide\` lists them); write nothing for ${COMMAND} in a project folder`
          : `leave \`-o\` out to write it into your colony, or give \`-o -\` to print it`,
    },
  );
}
