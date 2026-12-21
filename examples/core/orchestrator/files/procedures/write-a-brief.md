# Write a brief for a cheap lane

A cheap lane does well with a brief that leaves nothing to guess:

- **Task:** one sentence with the outcome, not the steps.
- **Inputs:** the files, links and earlier outputs it needs, by path or id.
- **Done when:** a check anyone could run: a command that passes, a file that exists, a page that shows something.
- **Outputs:** what it hands in, by type (`file`, `doc`, `pr`, `url`).
- What it must not do (touch other folders, merge, spend).

Give it with `{{command}} assign <person> --goal <goal> --task "<task>" --done-when "<check>"`, or as a plan entry.
