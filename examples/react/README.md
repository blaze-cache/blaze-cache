# Blaze Cache — React example

A standalone React + TypeScript demo for [`@blaze-cache/react`](../../packages/react): the
provider, the reactive value/query/async hooks and the imperative verbs, all reading one
WebAssembly cache through [`@blaze-cache/integration-core`](../../packages/integration-core).

Unlike the `react-query` and `swr` examples, there is no third-party data library here —
the hooks _are_ the data layer. The page renders inside `<StrictMode>` on purpose, so the
dev-mode double render proves that a load is never started twice and no listener survives
unmount.

- **A paged query** — `useBlazeQueryState` holds the first page of `todos:` (5 rows, values
  included) and re-runs it on every mutation; **Load more** walks the cursor, **Refresh**
  restarts from page one. Every row shows a `same object` badge when the value it renders
  is literally the cache's own reference — no clone, no proxy.
- **A single value** — `useBlazeValue` + `useBlazeSet` on one key. Editing it re-renders
  that key's subscribers and nothing else.
- **A Suspense value** — `useBlazeAsyncValue(key, { suspense: true, load })` fetches a fake
  profile (400 ms of artificial latency) inside `<Suspense>`, then stores it by reference.
  **Refetch** drops the key, which suspends again and re-runs the loader; the loader reads
  the cache first, so a reload costs no request at all (`server hits` stays put).
- **The imperative verbs** — `useBlazeInvalidate()` purges by key, tag, kind or everything;
  `useBlazeFlush()` lands queued writes in IndexedDB. A live `cache.stats()` readout and a
  `multiplexerStats()` view count show what the shared subscription multiplexer is holding
  at that moment.
- **Persistence & tiered toggles** — the cache persists to IndexedDB and is _tiered_ by
  default (disk is the source of truth, memory is a bounded working set). Flip either with
  `?persistence=off` / `?tiered=off` — the header links do it for you and the page reloads
  with a fresh cache. Tiered mode makes the query run through `queryAsync()` and the
  profile card read through `getAsync()`.

## Run

From the repository root:

```sh
pnpm install
pnpm dev:react
```

then open <http://localhost:5181/>.

Or from this directory once the packages are built (`pnpm build:packages` at the root):

```sh
pnpm --filter blaze-cache-example-react dev
```

`pnpm build` here type-checks and produces a production bundle in `dist/`; `pnpm preview`
serves it with the same fake API the dev server runs.

## What it wires up

`src/blaze.ts` creates the one cache for the page — indexed (so the query hook can run
filters), tiered, with a 64-entry capacity and a 64 KB disk budget — plus the tag
hierarchy the imperative helpers purge by, the newest-first `todoKey()` (an inverted
timestamp, so a fresh todo lands at the top of page one), a first-run seed, and the
profile loader:

```ts
export async function loadProfile(key: string): Promise<Profile> {
  const resident = (await cache.getAsync(key)) as Profile | undefined;
  if (resident !== undefined) return resident;

  const response = await fetch('/api/profile', { cache: 'no-store' });
  if (!response.ok) throw new Error(`profile request failed with ${response.status}`);
  const profile = (await response.json()) as Profile;
  cache.set(key, profile, { tags: [TAGS.profile] });
  return profile;
}
```

`src/main.tsx` mounts `<StrictMode><BlazeProvider cache={cache} onError={...}>`. An
`onError` on the provider is the single place a failing listener or hook reports to —
nothing throws through React's render path on its own.

`src/App.tsx` composes the four panels. The fake API lives in `vite.config.ts` as a
dev-server middleware (`/api/profile` plus `/api/__stats`), so no backend is needed.
