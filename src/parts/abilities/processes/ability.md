# Processes

A process is a job with a trigger: a schedule, an event or a message. It runs once per firing (`once`), or stays and is
woken by each firing (`ongoing`).

- **Create one:** `{{command}} create process <name> --schedule "<cron>"` (five fields, local time), `--event <type>`
  (e.g. `task.done`, or a trigger's own event) or `--messages`, with `--lane <lane>` or `--tier <tier>`,
  `--ability <name>` for each ability it needs, and `--as <person>` when it should run with a person's files.
- **Describe its job** in `processes/<name>/process.md`: it's the brief of every firing.
- **Skip firings with nothing to do** with `--skip-if <check>` (e.g. `unchanged` with `--skip-arg path=<file>`), so a
  firing that has nothing to do costs no model call.
- Its reports go to its `report_to`: you, or a person.
- A process you create gets at most your own limits and only the credentials and site logins you hold.
