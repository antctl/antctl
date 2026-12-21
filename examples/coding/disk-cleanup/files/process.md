# Free disk the cleanup job couldn't

Each firing is a message from the `disk-watch` step (a worktree that couldn't be removed, or a task waiting for
disk), or the weekly schedule.

1. **A worktree that couldn't be removed** (`disk.stuck`): find what holds a file in its folder open (an editor, a
   watcher, a build server, a terminal). Stop it only when it's a leftover of a finished run; anything else, ask the
   owner with `{{command}} request you "<what holds it open, and may I stop it?>"`. Never delete the folder yourself:
   the job removes it on its next pass.
2. **A task waiting for disk** (`task.disk-wait`): list the open tasks and their worktrees (`{{command}} status`),
   and tell each assigner which of theirs look finished or abandoned: `{{command}} message <assigner> "<task> holds
   a worktree; drop it if it's no longer needed"`.
3. **The weekly look:** read the disk lines of `{{command}} doctor` and the budgets. Report the use per project and
   anything growing fast; `done` with "nothing to free" when all is well.
4. Report what you freed and what you couldn't, with the folders and processes you found.
