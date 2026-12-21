# Front doors

How a run reaches {{product}}, and how your owner reaches you.

- **The terminal** is the front door in this version: your shell has the `{{command}}` command first on its PATH, and
  every call you make with it is yours. It finds what serves your run through the variables your run was given, so
  run it from your own shell, as is.
- Every call is checked against your limits; one you may not make exits with code 3 and is recorded.
- What your owner says reaches you through your inbox, tagged with its front door (`cli` for the terminal), as a
  message, a request's answer or a task.
- `{{command}} --help` lists every command; `{{command}} <command> --help` shows one.

## Giving jobs from the main session

The main session is the agent session your owner works in. It gives each job your owner asks for to {{product}}, never
to its own tool's subagents or helpers, so the job is recorded, shows in the UI's agent tree with its tokens, works in
its own worktree in a folder with version control, and can be undone:

- `{{command}} assign --bare --lane <a cheap ready lane> --task "<what to do>" --done-when "<how to tell>"`, or
  `{{command}} assign <person> --task "…"` for a person of the space's project. With no `--goal` or `--part-of` the
  task gets a one-off goal named after it, in the project whose folder holds the current folder.
- A strong model only when your owner names one; background work stays on the cheap ones.
- To answer in the main session: `{{command}} wait <task> --json`, then say what it did, where its result is (each output's
  full path, branch or link) and how many tokens it used.
- A question from an agent that nobody above it could answer reaches the main session: `{{command}} wait` returns it,
  and `{{command}} answer <id> "<text>"` answers it.
- Do a job yourself only when your owner asks you to; what your tool's own helpers run still shows
  (`{{command}} helpers`), but it isn't isolated or undoable.
