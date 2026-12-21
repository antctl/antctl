# Tests and checks

Run the project's own tests and checks, read what they say, and report it.

- Find how the project runs its tests: its rules and knowledge in your start-up context first, then the repo's own
  files (a package manifest's scripts, a Makefile, a CI workflow). Prefer the command the project uses in CI.
- Run the narrowest set that covers your change first, then the whole suite before you report `done`.
- A failing test you didn't cause: say so in `UNSURE`, with the test's name and the first lines of its failure, and
  don't change it to make it pass unless your brief asks you to.
- Keep long logs out of your report: name the log file with a `file` output and give the summary line as a `tests`
  output, e.g. `tests 412 passed, 0 failed`.
- A check that needs a login or a service you don't have is `blocked`: say what it needs.
