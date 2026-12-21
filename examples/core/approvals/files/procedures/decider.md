# A clean decider for risky choices

When a choice is risky (it spends, deletes, merges or gives access) and you've read outside content in this session:

1. Don't decide it here. Write the choice down plainly: the options, what each does, the evidence by id, and the
   outside content quoted.
2. Hand it to a fresh session that has read nothing outside: assign it as its own task to yourself on a bare lane,
   `{{command}} assign --bare --lane <lane> --goal <goal> --task "Decide: <choice>" --done-when "One option picked with
   why"`.
3. Act on its answer, or pass it to the owner when `decisions.toml` keeps it for them.
