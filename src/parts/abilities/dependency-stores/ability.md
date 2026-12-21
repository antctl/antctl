# Dependency stores

Every worktree of a project shares one store of downloaded dependencies per tool, so installing in a new worktree
links what's there instead of downloading and copying it again. Your prompt says which stores your run has.

- **Install with the store.** The variable that points the tool at its store is already in your environment (e.g.
  `npm_config_store_dir` for pnpm, `PIP_CACHE_DIR` for pip); don't override it, and don't pass another store or cache
  folder on the command line.
- **A tool that can't share a store** gets its big folder (e.g. `vendor/`) linked from one shared copy per lockfile.
  If it's linked already, it's up to date for your lockfile: don't delete it or install into it from scratch. If it
  isn't there, install as usual; {{product}} shares the folder after your run.
- **When you change the lockfile,** install again: a new shared copy is made for it, and the old one stays for the
  worktrees that still use it.
- **A tool whose store isn't set up yet:** add it to the project's setup recipe (`[[deps]]` with its `tool`, and
  `store_env` when the table in this ability's `stores.toml` doesn't know it), and say so in your report.
