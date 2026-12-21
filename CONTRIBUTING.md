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

## Releasing

For maintainers. A version goes out from GitHub Actions (`.github/workflows/release.yml`) when its tag is pushed. GitHub runs the checks and the suite on Linux only, so first run the whole suite on Windows:

```sh
npm version X.Y.Z --no-git-tag-version
pnpm test          # on Windows; a file that times out under load is run again on its own
git commit -am "antctl X.Y.Z"
git tag -a vX.Y.Z -m "antctl X.Y.Z"
git push origin main vX.Y.Z
```

A test file that times out while the whole suite runs is run again alone (`pnpm vitest run test/<file>`); a timeout that passes alone isn't a failure.

The workflow checks that the tag is `package.json`'s version, runs the checks and the whole suite on Linux, publishes to npm with provenance (trusted publishing, no token), and creates the GitHub Release with generated notes, marked Latest. Running the workflow by hand (Actions, Release, Run workflow) is a dry run: everything runs, nothing is published.

## License

antctl is Apache-2.0. By contributing you agree that your contribution is licensed under Apache-2.0, the same as the project (inbound is outbound).

A sign-off is welcome but not required. To add one, commit with `git commit -s`; it adds a `Signed-off-by:` line, as in the [Developer Certificate of Origin](https://developercertificate.org/).
