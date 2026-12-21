// `init` step 2 (FR-15.15, FR-15.18): creates what's missing in your colony (the layout's folders,
// the default settings files, the ledger) and records each file it created as that file's first
// change (ADR-0029). It never changes a file that's already there.
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ToolReport } from '../adapters/detect.js';
import { coreCaller, type Caller } from '../cli/caller.js';
import { AppError } from '../errors.js';
import { writeTextFile, assertWritable } from '../files/write.js';
import { readVersion, recordHeld } from '../history/recorder.js';
import { laneAdditions, withAdditions } from '../lanes/apply.js';
import { LANES_FILE, parseLanes } from '../lanes/lanes-file.js';
import { upkeepLanes, type LaneUpkeep } from '../lanes/upkeep.js';
import { DEFAULT_SETTINGS, type Settings } from '../settings/settings.js';
import { LEASES, openLedger, type FileChange, type RecordedFile } from '../ledger/ledger.js';
import { appVersion } from '../app.js';
import { EXAMPLES_DIR } from '../example/index.js';
import { BUILT_IN_DIR } from '../mods/loader.js';
import { noteAppVersion, type AppFacts } from '../mods/update.js';
import { ledgerFile } from './home.js';
import { DEFAULT_FILES, DEFAULTS_DIR, LAYOUT_FOLDERS, defaultText } from './layout.js';

export interface SetUp {
  /** Folders created, relative to your colony (`.` is the folder itself). */
  folders: string[];
  /** Settings files created, relative to your colony. */
  files: string[];
  /** True when the ledger was created now. */
  ledgerCreated: boolean;
  owner: string;
  machine: string;
  /** Changes made outside the harness since the ledger last looked, recorded first. */
  outside: RecordedFile[];
  /** The created files' first changes; a later change to lanes.toml is in `upkeep.recorded`. */
  recorded: RecordedFile[];
  /** Lanes added to lanes.toml for the ready agent tools. */
  lanesAdded: { tool: string; name: string }[];
  /** Why lanes.toml couldn't be read, so no lane was added. */
  lanesError?: AppError;
  /** Each lane's state set from the agent tools (FR-15.10). */
  upkeep?: LaneUpkeep;
}

/** Creates whatever of your colony is missing, as `caller`. */
export async function setUpFolder(
  home: string,
  caller: Caller,
  options: {
    defaultsDir?: string;
    appDir?: string;
    settings?: Settings;
    /** The agent tools doctor found: lanes for the ready ones go into lanes.toml (FR-15.15). */
    reports?: readonly ToolReport[];
    /** The app it runs as, for the `app.version` row (P11 point 0.18); this one by default. */
    app?: AppFacts;
  } = {},
): Promise<SetUp> {
  const settings = options.settings ?? DEFAULT_SETTINGS;
  assertWritable(path.join(home, '.'), options.appDir);
  const folders: string[] = [];
  for (const folder of ['.', ...LAYOUT_FOLDERS]) {
    const abs = path.join(home, folder);
    if (existsSync(abs)) continue;
    mkdirSync(abs, { recursive: true });
    folders.push(folder);
  }

  const file = ledgerFile(home);
  const ledgerCreated = !existsSync(file);
  const ledger = await openLedger(file, {
    caller,
    create: true,
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
  });
  try {
    const lease = await ledger.takeLease(LEASES.fileHistory);
    if (!lease.taken) {
      throw new AppError('another process is recording file history in this folder right now', {
        fix: 'run init again in a moment',
      });
    }
    let outside: RecordedFile[];
    let lanesError: AppError | undefined;
    const lanesAdded: { tool: string; name: string }[] = [];
    const recorded: RecordedFile[] = [];
    const files: string[] = [];
    try {
      outside = await recordHeld(ledger, home);
      const changes: FileChange[] = [];
      for (const defaults of DEFAULT_FILES) {
        const abs = path.join(home, defaults.path);
        if (lstatSync(abs, { throwIfNoEntry: false })) continue;
        let text = defaultText(defaults, options.defaultsDir ?? DEFAULTS_DIR);
        if (defaults.path === LANES_FILE && options.reports) {
          const additions = laneAdditions(parseLanes(text, abs), options.reports);
          text = withAdditions(text, additions, abs);
          lanesAdded.push(...additions.lanes.map(({ tool, name }) => ({ tool, name })));
        }
        await writeTextFile(abs, text, { appDir: options.appDir });
        files.push(defaults.path);
        const version = await readVersion(abs);
        if (version) changes.push({ path: defaults.path, ...version });
      }
      if (changes.length > 0) recorded.push(...(await ledger.recordFiles(changes)));
    } finally {
      await ledger.releaseLease(LEASES.fileHistory);
    }
    // Running init again: the lane upkeep adds lanes for new tools or models, as doctor's does
    // (FR-08.07); nothing you wrote changes.
    let upkeep = options.reports
      ? await upkeepLanes(ledger.as(coreCaller()), home, options.reports)
      : undefined;
    if (upkeep?.error) {
      lanesError = upkeep.error;
      upkeep = undefined;
    } else if (upkeep) {
      lanesAdded.push(...upkeep.added.map(({ tool, name }) => ({ tool, name })));
    }
    // The app it was set up with, so the next update can say what changed (FR-04.10, FR-16.06).
    await noteAppVersion(
      ledger,
      home,
      options.app ?? { version: appVersion(), builtInDir: BUILT_IN_DIR, examplesDir: EXAMPLES_DIR },
    );
    await ledger.snapshot({ replace: false, keep: settings.ledger.snapshots });
    const meta = await ledger.meta();
    return {
      folders,
      files,
      ledgerCreated,
      owner: meta.owner ?? '',
      machine: ledger.machine,
      outside,
      recorded,
      lanesAdded,
      ...(lanesError ? { lanesError } : {}),
      ...(upkeep ? { upkeep } : {}),
    };
  } finally {
    await ledger.close();
  }
}
