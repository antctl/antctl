// `--own-setup` of `person set`, `process set` and `project set`: written into the part's own
// settings file. `default` takes it out. Anything that adds to what a run gets is only yours.
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { currentPart } from '../agents/change-part.js';
import {
  agentDir,
  PROJECT_FILE,
  projectDir,
  projectSettingsPath,
  SETTINGS_FILES,
  settingsPath,
} from '../agents/files.js';
import { projectFiles } from '../agents/project.js';
import { AppError } from '../errors.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import { COMMAND } from '../name.js';
import { onlyNarrows, ownSetupOption, ownSetupSaying } from '../own/setting.js';
import type { Context } from './context.js';
import { redactionNotices, withLedger } from './open.js';

export const OWN_SETUP_HELP =
  'how much of your own setup its runs get: all, project, skills, none, or names (repeatable); "default" takes it out';

export async function changeOwnSetup(
  ctx: Context,
  kind: 'person' | 'process' | 'project',
  name: string,
  typed: readonly string[],
): Promise<void> {
  const value = typed.join(',') === 'default' ? null : ownSetupOption(typed);
  const recorded = await withLedger(ctx, async (ledger) => {
    if (value === null || !onlyNarrows(value)) ledger.onlyYou(`${kind} set --own-setup`);
    if (kind === 'project') {
      const project = await ledger.project(name);
      if (!project) {
        throw new AppError(`there's no project "${name}"`, {
          fix: `see the projects with \`${COMMAND} project list\``,
        });
      }
    } else {
      await currentPart(ctx.home.dir, ledger, kind, name);
    }
    return writeRecorded(ledger, ctx.home.dir, async () => {
      const file =
        kind === 'project'
          ? path.join(projectDir(ctx.home.dir, name), PROJECT_FILE)
          : path.join(agentDir(ctx.home.dir, kind, name), SETTINGS_FILES[kind]);
      if (kind === 'project' && !existsSync(file)) {
        mkdirSync(path.dirname(file), { recursive: true });
        const folder = (await ledger.project(name))?.path ?? '';
        await writeTextFile(file, projectFiles(name, folder)[PROJECT_FILE]!);
      }
      await editTomlFile(file, [{ path: ['own_setup'], value }]);
      return [kind === 'project' ? projectSettingsPath(name) : settingsPath(kind, name)];
    });
  });
  ctx.io.stdout(
    `${kind} ${name}: own setup ${value === null ? '(the default)' : ownSetupSaying(value)}\n`,
  );
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}
