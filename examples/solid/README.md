# Blaze Cache — Solid example

A standalone Solid + TypeScript demo for [`@blaze-cache/solid`](../../packages/solid): the
client-only provider, the signal-backed value/query/async accessors and the imperative verbs,
all reading one WebAssembly cache through
[`@blaze-cache/integration-core`](../../packages/integration-core).

Unlike a third-party data library demo, the accessors _are_ the data layer. Solid runs this
page headless of any framework magic: every accessor registers `onCleanup`, so tearing the
owner down releases its subscription — the page's stats panel shows the multiplexer's view
count live while you interact.

- **A paged query** — `createBlazeQuery` holds the first page of `todos:` (values included)
  and re-runs it on every mutation; **Load more** walks the cursor, **Refresh** restarts from
  page one. Every row shows a `same object` badge when the value it renders is literally the
  cache's own reference — no clone, no proxy.
- **A reactive filter** — the query takes a getter (`() => ({ prefix, limit: pageSize() })`),
  so the **5 / page** and **10 / page** buttons change the filter's _content_ and the
  subscription follows: no unmount, no remount, one holder.
- **A single value** — `createBlazeValue` on one key. Editing it updates that key's
  subscribers and nothing else; the badge proves the signal still holds `peek()`'s exact
  object.
- **An async value** — `createBlazeAsyncValue(key, { load })` fetches a fake profile (400 ms
  of artificial latency) through the accessor's loader, then stores it by reference.
  **Refetch** drops the key, which returns the state to `pending` and re-runs the loader; the
  loader reads the cache first, so a reload costs no request at all (`server hits` stays
  put). There is no `<Suspense>` — Solid's Suspense pairs with `createResource`, so the card
  branches on `status` instead.
- **The imperative verbs** — Solid has no imperative hooks: the context hands you the cache,
  and `purgeKind`/`invalidateTags`/`clear`/`flush` are called on it directly. Failures are
  routed to the provider's `onError` with source `'imperative'`. A live `cache.stats()`
  readout and a `multiplexerStats()` view count show what the shared subscription multiplexer
  is holding at that moment.
- **Persistence & tiered toggles** — the cache persists to IndexedDB and is _tiered_ by
  default (disk is the source of truth, memory is a bounded working set). Flip either with
  `?persistence=off` / `?tiered=off` — the header links do it for you and the page reloads
  with a fresh cache. Tiered mode makes the query run through `queryAsync()` and the profile
  card read through `getAsync()`.

> **Client-only by contract.** Every entry point of `@blaze-cache/solid` throws during a
> server render (`isServer` from `solid-js/web`). `renderToString()` with this binding is not
> supported and SolidStart is a 0.7.0 target — this example is a browser app, full stop.

## Run

From the repository root:

```sh
pnpm install
pnpm dev:solid
```

then open <http://localhost:5182/>.

Or from this directory once the packages are built (`pnpm build:packages` at the root):

```sh
pnpm --filter blaze-cache-example-solid dev
```

`pnpm build` here type-checks and produces a production bundle in `dist/`; `pnpm preview`
serves it with the same fake API the dev server runs.

## What it wires up

`src/blaze.ts` creates the one cache for the page — indexed (so the query accessor can run
filters), tiered, with a 64-entry capacity and a 64 KB disk budget — plus the tag hierarchy
the imperative helpers purge by, the newest-first `todoKey()` (an inverted timestamp, so a
fresh todo lands at the top of page one), a first-run seed, and the profile loader:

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

`src/main.tsx` mounts `<BlazeProvider cache={cache} onError={...}>` with Solid's `render()`.
An `onError` on the provider is the single place a failing listener or accessor reports to.

`src/App.tsx` composes the four panels. The fake API lives in `vite.config.ts` as a
dev-server middleware (`/api/profile` plus `/api/__stats`), so no backend is needed.
