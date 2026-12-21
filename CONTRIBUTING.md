# Contributing

Thanks for helping. For anything bigger than a small fix, open an issue first so we can agree on the idea before you write code.

## Set up

You need Node 24 or newer and pnpm. The pnpm version is in `packageManager` in `package.json`; with Corepack, `corepack enable` picks it up.

```sh
pnpm install
pnpm build        # builds to dist/
pnpm lint         # eslint and a prettier check
pnpm typecheck
pnpm test
```

`pnpm test` is long: over ten minutes. It runs in two passes. The second pass uses real agent tools; a test that needs a tool skips when the tool is not installed. While you work, run only the tests for what you changed, for example `pnpm vitest run test/<file>`, or `pnpm test:changed`.

Run the built CLI with `node dist/bin.js`.

## Code style

- TypeScript, ES modules.
- Prettier formats the code (`pnpm format`) and ESLint checks it. `pnpm lint` must pass.
- Line endings are LF.
- The app's name lives only in `src/name.ts`. Do not write it in other strings; import it.

## Changes

- Keep a change focused on one thing.
- Add or update a test for behaviour you change.
- Say in the pull request what changed and why.

## License

antctl is Apache-2.0. By contributing you agree that your contribution is licensed under Apache-2.0, the same as the project (inbound is outbound).

A sign-off is welcome but not required. To add one, commit with `git commit -s`; it adds a `Signed-off-by:` line, as in the [Developer Certificate of Origin](https://developercertificate.org/).
