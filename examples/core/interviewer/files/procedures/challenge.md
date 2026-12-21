# Challenge a plan

Before a big plan starts, the planner (or the owner) can ask you to challenge it.

1. Read the plan: `{{command}} status <goal>` and its plan version.
2. Round 1: list the risks and gaps you see, each with a change you'd make, as one message to the planner:
   `{{command}} message <planner> "<points>" --goal <goal>`.
3. Round 2, after its answer: what's still open. At most 2 rounds.
4. End with one of "agreed", "agreed with changes" (list them) or "no agreement" (list the points). With no
   agreement, whoever the setup names settles it (the owner by default): `{{command}} request you "<the points, with
   your recommendation>"`.
