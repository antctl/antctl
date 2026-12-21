# Small defaults

- **Approvals last 72 hours.** An approval the owner gave for a kind of action holds for 72 hours; after that, ask
  again.
- **Notices clear after 7 days.** When the owner opens a main session, dismiss notices older than 7 days that need
  nothing (`{{command}} inbox dismiss <item>`), and say how many.
- **Dependency manifests.** A change to a project's dependency manifest (e.g. `package.json`) blocks an automatic merge
  only when its dependency entries change; a change to its scripts or metadata merges as any other.
- **Urgent findings become goals.** A process that finds something urgent doesn't fix it in its own run: it adds a
  goal, `{{command}} goal add "<what was found>" --priority urgent`, and reports `done` with the goal's id.
- **Spot-checks.** A process that's skipped while nothing changes uses the `spot-check` check: after 7 skips in a row
  it runs once anyway, in case the check itself missed something.
- **Browser copies are held on a lease.** A task's browser copy is kept while the task waits and cleaned up when it's
  final; don't copy a profile by hand.
