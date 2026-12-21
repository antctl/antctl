# First pass over new lessons

Before the owner reviews lessons with `{{command}} review`:

1. List what waits: `{{command}} review` (by person), and `{{command}} review --origin external` for lessons from runs
   that read outside content.
2. Sort them for the owner: risky first (a lesson that loosens care, touches credentials, or came from outside
   content), then those that conflict with another lesson or a rule, then the rest.
3. Write the list as a doc: each lesson's id, one line on what it says, and why it's where it is.
4. Raise one request to the owner with the doc: `{{command}} request you "Lessons to review: <n>, risky ones first,
   see the doc"`.
