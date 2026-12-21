# Pick a task's worktree

Whoever assigns a coding task names its worktree, with `--worktree` on `{{command}} assign` or `worktree` in a plan's
`[[task]]`. Pick by what the task builds on:

| The task | Its worktree |
|---|---|
| New work from the main branch | `fresh` (the default): a new worktree on a new branch |
| Rework after a review or a conflict | not a new task: a retry, a new run in the task's own worktree on the same branch |
| Work that builds on another task's branch before it's merged | `on:<task>`: that task's worktree, handed over with its changes |
| A person's long series of small changes to one project | `mine`: the person's reused worktree, one task at a time |

- **Fresh,** for anything that can start from the main branch: `{{command}} assign coder --goal <goal> --task
  "<what>" --done-when "<check>" --worktree fresh`.
- **Rework** keeps the review's findings in the retry's reason: `{{command}} task <task> retry --why "<the
  findings>"`. The run works in the task's own worktree (`own`), so what earlier runs left is there.
- **Building on another task** waits for it to hand in first: `{{command}} assign coder --goal <goal> --task
  "<what>" --done-when "<check>" --worktree on:<task> --waits-for <task>`. Its uncommitted changes come along, so ask
  its owner to commit first. In a plan, `worktree = "on:<key>"` names another task of the same plan.
- **The person's own,** for a run of small fixes by one person: `{{command}} assign coder --goal <goal> --task
  "<what>" --done-when "<check>" --worktree mine`. It serves one task at a time; the next waits.
- A task never starts in a worktree holding another task's changes that weren't handed over, so nothing lands
  silently in someone else's work.
- **No version control,** or an owner without the worktrees ability: there's no worktree. A choice is taken with a
  note and ignored, and the task works in the project's folder itself, one run at a time; every file it changes goes
  into file history.
