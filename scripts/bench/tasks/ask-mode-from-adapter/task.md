# Task: whether a lane's tool can ask comes from its adapter

In this repository (the antctl CLI), the console decides whether a lane's agent tool can "ask before it changes files
or runs commands" from a hand-written set, `NO_ASK_MODE` in `src/console/session.ts`, which lists no tool. The real
answer is each adapter's `askFlags()` (see `src/adapters/contract.ts`): an array when the tool has an ask mode, `null`
when it hasn't. A custom adapter whose `askFlags()` returns `null` is therefore shown wrongly.

Make it come from the adapter, the way `canTrim` already comes from each adapter's `trim()` for `status --lanes`:

- `antctl status --lanes --json` gives every lane an `asks` field: `true` when its tool's adapter has `askFlags()` and
  it returns an array, `false` when it returns `null` or the adapter has no `askFlags`.
- The console's `laneAsks(lane)` (in `src/console/session.ts`) reads the lane's `asks` field: `false` only when it is
  `false`; a lane without the field counts as asking, as today.
- `NO_ASK_MODE` is removed.

Keep the change small and in the style of the surrounding code. You may add or update tests. Don't run the whole
test suite (it takes over ten minutes); run only the tests you touch.
