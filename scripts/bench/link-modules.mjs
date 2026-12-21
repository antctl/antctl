// The bench flow's first step (P26 point 15): links this checkout's node_modules into the folder it
// runs in, as the harness does for the other setups' worktrees, so the flow's steps can typecheck.
// A link already there is kept. antctl unlinks it before it removes the worktree (`unlinkShared`).
import { existsSync, symlinkSync } from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
if (!root) {
  console.error('usage: node link-modules.mjs <checkout>');
  process.exit(2);
}
const target = path.join(process.cwd(), 'node_modules');
if (existsSync(target)) {
  console.log(`node_modules is there already: ${target}`);
} else {
  symlinkSync(path.join(root, 'node_modules'), target, 'junction');
  console.log(`linked ${target} to ${path.join(root, 'node_modules')}`);
}
