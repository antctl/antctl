# The setup recipe

A project's setup recipe, `team/projects/<project>/setup.toml` in the colony, says how a worktree of it is
made ready. {{product}} reads it only from there, never from your worktree or the repository, so a branch can't change
its own setup. When your brief has a `Setup` part, run what it says in your worktree first.

```toml
setup = ["pnpm", "install", "--frozen-lockfile"]   # the command you run first: a program and its arguments
build_output = ["dist"]                             # build output folders, cleaned when stale

[[deps]]                 # a shared store: the tool, and the variable pointing it at the store
tool = "pnpm"            # store_env = "…" when the dependency-stores table doesn't know the tool

[[deps]]                 # or a folder shared per lockfile, for a tool that can't share a store
tool = "bundler"
folder = "vendor"
lockfile = "Gemfile.lock"

[[copy]]                 # a local file copied in for agents granted it: a kind = "file" credential
credential = "dotenv"
to = ".env"

[servers]
env = { GRADLE_OPTS = "-Dorg.gradle.daemon=false" }   # turns background build servers off
stop = ["gradle", "--stop"]                            # run in the worktree when your run ends, no shell
```

- **No recipe yet:** find the steps as you work (the project's README, its lockfiles, its CI config), then write
  the recipe so the next run doesn't have to. Keep it to what's needed.
- **A step turns out wrong** (a command fails, a tool is missing from `[[deps]]`): fix the recipe, and say what you
  changed in your report.
- **A recipe that doesn't parse** is left out, and your brief says so: fix it.
- **Copied files** (e.g. `.env`) hold secrets: never commit them, print them or copy their values elsewhere. Only
  agents granted the file get a copy.
- **Background build servers** keep files open and outlive runs: prefer turning them off with `[servers] env`, and
  give `[servers] stop` for the ones that can't be.
