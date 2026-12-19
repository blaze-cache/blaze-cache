# `@blaze-cache/next` example — App Router SSR parity

The Stage 2 example from the 0.6.0 roadmap: a server component that never touches wasm,
a client provider that restores what the server sent, and `withBlazeFetch` behaving like
`revalidateTag` on the client.

## What it demonstrates

| Piece                                                                                                                                          | Where                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Server→client bridge: `makeSnapshotFromRecords(records)` → `<BlazeCacheProvider initialSnapshot>`                                              | `app/page.tsx`, `components/blaze-shell.tsx` |
| `useBlazeHydrated()` flips only after the snapshot restore **and** the IndexedDB hydrate settle                                                | `components/todo-list.tsx` (`#blaze-gate`)   |
| Identical server HTML and first client pass — no hydration warnings                                                                            | `e2e/hydration.spec.ts`                      |
| `withBlazeFetch` stamping `framework → next → next:route → next:route:todos`, and `invalidateTags('next:route')` behaving like `revalidateTag` | `components/fetch-demo.tsx`                  |
| No wasm on the server: the build fails if any `.next/server` bundle reaches `@blaze-cache/core`'s root or the wasm binary                      | `scripts/check-server-bundle.mjs`            |

The cache is created **in an effect on the client only**. The server page imports just
`@blaze-cache/integration-core/snapshot` (whose only runtime core import is
`@blaze-cache/core/shared`), and the fetch demo — which does reach the wasm-backed root
through `@blaze-cache/fetch` — is loaded with `next/dynamic({ ssr: false })`, so it is
never part of a server bundle.

## Running it

```bash
# from the repository root: build the wasm, the packages, then the example
pnpm build
pnpm --filter blaze-cache-example-next dev      # development
pnpm --filter blaze-cache-example-next build    # production build + the server-bundle check
pnpm --filter blaze-cache-example-next start
```

Or `pnpm dev:next` at the root for the build-then-dev shortcut.

## The parity suite

```bash
pnpm --filter blaze-cache-example-next build     # next build + check-server-bundle
pnpm --filter blaze-cache-example-next test:e2e  # Playwright against `next start`
```

Two tests, Chromium:

1. **Parity** — fetches the raw server HTML, then loads the page with a recorder installed
   before any page script: the hydration gate must start `false` in the server markup and
   flip exactly once to `true`, the seeded list must end up byte-identical to what the
   server sent, and React must log no hydration mismatch (minified error codes included).
2. **Seeding + revalidation** — the snapshot's records are staged beside the live cache
   (read via `readRestored`, since restores are not writes), then `withBlazeFetch` walks
   MISS → HIT, and one `invalidateTags('next:route')` sends it back to MISS.

The gate's own ordering contract — restore before hydrate, both before the flip — is
pinned by the package's unit tests in `packages/next/test`; this suite proves the same
contract end-to-end through a real Next server render.
