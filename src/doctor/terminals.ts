// Doctor's terminal host check (FR-15.12; ADR-0032 point 4, ADR-0003): whether the pseudo-terminal
// and the terminal emulator load on this machine. When they can't, the daemon keeps no live
// terminals: the UI shows an agent's log instead, and everything else works. It loads
// the packages and starts nothing.
import { COMMAND } from '../name.js';
import { loadTerminalKit, type KitLoader } from '../terminals/kit.js';
import type { Finding } from './doctor.js';

export async function checkTerminals(loader: KitLoader = loadTerminalKit): Promise<Finding[]> {
  const load = await loader().catch((error: unknown) => ({
    on: false as const,
    why: error instanceof Error ? error.message : String(error),
  }));
  if (load.on) {
    return [
      {
        check: 'terminals',
        level: 'ok',
        message: `terminal host on: ${load.kit.describe}; the background helper keeps live terminals`,
      },
    ];
  }
  return [
    {
      check: 'terminals',
      level: 'warning',
      message: `terminal host off: ${load.why}. The background helper keeps no live terminals, so the UI shows an agent's log instead of its terminal`,
      fix: `reinstall ${COMMAND} with its optional dependencies (npm installs the pseudo-terminal's binary for this OS and CPU); on a machine with none, the UI keeps showing logs`,
    },
  ];
}
