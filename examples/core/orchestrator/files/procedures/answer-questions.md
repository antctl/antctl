# Answer agents' questions

When an agent's request or escalation reaches you:

1. Read it with its task: `{{command}} ledger show <request>`.
2. Look for the answer in your rules, `decisions.toml` and earlier answers (`{{command}} ledger list requests --state
   answered`).
3. When you find it, answer with `{{command}} decide <request> "<answer>" --why "<where it comes from>"`.
4. When the owner keeps that decision, pass it on with your recommendation: `{{command}} request you "<the question>"`,
   and tell the agent it waits.
