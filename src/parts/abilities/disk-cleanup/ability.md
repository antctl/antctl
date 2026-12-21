# Disk cleanup

{{product}} runs a cleanup job with no model: it removes the worktrees of finished tasks and the browser copies of
finished browser tasks, deletes build output nobody touched for a week (the folders a project's setup recipe lists
under `build_output`), and prunes git's list of worktrees. You're woken only when it can't do that by itself.

- **A worktree that can't be removed** comes to you as an alert naming its folder (`work/<project>/t/<id>`) and what
  git said. Usually something holds a file in it open: an editor, a file watcher, a build server, a terminal whose
  working folder is in it, or an antivirus scan. Find it (on Windows e.g. Resource Monitor's "Associated handles", or
  `handle.exe` when it's installed; elsewhere `lsof +D <folder>`), and stop it only when it's a leftover of a finished
  run. A process you can't tell is a leftover belongs to your owner: ask with `{{command}} request you "…"`.
- **Never delete** a worktree of a task that isn't finished, your owner's own project folder, or anything outside
  the colony's `work/` and `browser/_tmp/`. The job tries again by itself; once the files are free, it
  removes the worktree on its next pass, so you don't remove it by hand.
- **A build tool that leaves servers running** is better fixed in the project's setup recipe: its `[servers] env`
  turns them off for runs and `[servers] stop` stops them when a run ends (see the setup-recipe ability).
- **Disk budgets:** a task that needs a new worktree while a budget is used up stays queued with the wait `disk`
  (`{{command}} status` shows it), and its assigner is told. Free room by finishing or dropping tasks whose worktrees
  are no longer needed, or ask whoever set the budget to raise it (`{{command}} limit set <agent> disk_budget 40GB`,
  or `[disk] disk_budget_gb` in the settings file for the total).
- Report what you freed and what you couldn't, with the folders and the processes you found.
