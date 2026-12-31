# Releasing Blaze Cache

Cutting a release is a lockstep operation: the workspace `Cargo.toml` (workspace version
and the two internal crate versions), `Cargo.lock`, the root `package.json` and all nine
publishable `packages/*/package.json` move together to the same version; the tag, the
GitHub release and the npm publish follow in that order.

Two constraints shape the order:

- **Direct pushes to `main` are rejected** — the version bump lands through a PR with the
  full CI matrix green.
- **GitHub immutable releases freeze assets at publish time.** An upload after publish
  fails with HTTP 422 and can never be backfilled, and deleting a published immutable
  release makes its tag name permanently unusable. The SBOM therefore has to be attached
  while the release is still a draft.

## 1. Green `main`

`pnpm lint`, `pnpm -r --filter '!blaze-cache-browser-tests' test`, `pnpm test`,
`pnpm typecheck` locally, plus the CI matrix (offline suites, browser suites, `bench:ci`,
wasm tests, audits). `bench:ci` is a same-runner A/B gate and can false-fail on runner
noise — re-run the job; that is the normal fix.

## 2. Version-bump PR

Branch, then bump the version set the release belongs to. This workspace has two groups,
and `pnpm check:versions` — a CI step and the first thing every publish script runs —
fails when either group drifts from a single version:

- **0.6.0 line** — root `package.json`, the eight packages it releases
  (`packages/{integration-core,react,next,vue,pinia,svelte,sveltekit,solid}/package.json`)
  and `INTEGRATION_CORE_VERSION` in `packages/integration-core/src/version.ts`.
- **0.5.0 line** — `Cargo.toml` (`workspace.package.version`, and the `version =` on both
  entries in `[workspace.dependencies]`), `Cargo.lock` (refresh with
  `cargo metadata --format-version 1 > /dev/null`) and the nine
  `packages/{axios,core,devtools,devtools-react,fetch,ky,ofetch,react-query,swr}/package.json`.
  This line is frozen while the 0.6 line prereleases.

Update the release plan's Definition of done (`docs/plan/*-roadmap.md`) in the same PR.
Message convention: `chore(release): promote <previous> to stable <new>` or
`chore(release): align packages on <new>`.

## 3. Tag

Tag the merge commit and push (the pre-push hook runs the full suite):

```sh
git tag -a vX.Y.Z -m "Blaze Cache vX.Y.Z — <headline>" <merge-commit>
git push origin vX.Y.Z
```

## 4. GitHub release — draft first, SBOM attached, then publish

```sh
pnpm generate:sbom
gh release create vX.Y.Z --draft \
  --title "vX.Y.Z – <headline>" \
  --notes-file notes.md \
  sbom.cdx.json
gh release edit vX.Y.Z --draft=false    # publish only once the asset is on
```

The `sbom.yml` workflow guards this on every publish: it regenerates the BOM from the tag
checkout and compares it with the attached asset (`scripts/compare-sbom.mjs`), failing
when the asset is missing or stale. A red SBOM run means a release shipped without its
BOM — and that cannot be repaired after the fact.

## 5. npm publish (maintainer)

Each publish script runs in two phases with a registry check between them: the fixed
0.6.0 group only works if `@blaze-cache/integration-core` is resolvable at the group's
version _before_ the bindings that peer on it go up — topological ordering alone does not
verify that (0.6.0 roadmap, Release tooling).

```sh
pnpm publish          # build → check:versions → integration-core → registry check → the rest → dist-tag `latest`
pnpm publish:rc       # the same two phases with --tag rc
pnpm publish:beta     # the same two phases with --tag beta
```

The `rc` and `beta` dist-tags keep their prereleases; verify with
`npm view @blaze-cache/core dist-tags`. If a phase fails mid-way, fix the cause and
re-run the script: versions that already exist are not uploaded twice, and the
publish-order check simply confirms the first phase's version before the second resumes.

## 6. Docs site

Promote the docs site in the `blaze-cache/docs` repository: the stable route takes the new
version's content, the previous stable becomes an archive route, and the beta route retires
until the next prerelease. Pushes to its `main` deploy to Pages.
