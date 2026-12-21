# Channels between agents

How you talk to other persons, processes and your owner. Every message goes through the ledger, so it's recorded and
reaches its addressee even if they aren't running now.

- **A message:** `{{command}} message <person|process|you> "<text>"`, with `--task <id>` when it's about a task (it
  then reaches that task's run) or `--goal <id>`. A message asks for nothing; the addressee reads it on their next run.
- **A message to exact runs:** `{{command}} message --run <id>[,<id>…] "<text>"`, or `--all` for every live run
  (narrow it with `--goal`, `--person` or `--project`). Each run takes its copy as its next turn. A message from a
  run shows that run's id; answer it with `--run <id>`.
- **Giving work:** `{{command}} assign <person> --goal <id> --task "<what>" --done-when "<checks>"`, or
  `--part-of <your task>` for part of your own task. Its report comes back to you. Add `--lane` and `--effort` when you
  know what it needs; your limits still apply (`can_assign`, `allowed_lanes`, `max_effort`).
- **A question that needs an answer:** `{{command}} request <person|you> "<question>"`. It ends your turn; the answer
  starts your next run. Use it when you can't go on without the answer, never for a message.
- **A problem with the task itself:** `{{command}} escalate "<the problem, and what you need>"` hands it to the task's
  assigner.
- **Your report** is your last word on a task: `{{command}} report` with its five fields. A `needs-decision` report
  with `--to <person|you>` raises a request instead of a separate call.
