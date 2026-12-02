# Devtools guide (0.5.0-beta.3)

**Status:** `0.5.0-beta.3` — headless observation (`@blaze-cache/devtools`), the React panel
and hook (`@blaze-cache/devtools-react`), disk-side metadata paging, cross-tab aggregation,
and the performance/privacy hardening pass. The devtools API surface is **frozen** after this
stage; later changes are fixes only.

This guide covers the in-app UI and its headless hook. The wire-level protocol, redaction
rules and zero-cost guarantees are documented in the
[`@blaze-cache/devtools` package README](../../packages/devtools/README.md); the threat model
is in [`devtools-threat-model.md`](../security/devtools-threat-model.md); the release plan is in
[`0.5.0-roadmap.md`](../plan/0.5.0-roadmap.md).

## 1. Attach a cache

Devtools never discovers caches globally — attach is explicit, so the cost stays at zero
until you opt in.

```ts
import { createCache } from '@blaze-cache/core';
import { attach } from '@blaze-cache/devtools';

const cache = await createCache({
  indexes: true, // optional but recommended: snapshots use bounded indexed reads
  persistence: { namespace: 'app' },
});
const handle = attach(cache, { label: 'HTTP cache' });
```

With `indexes: false`, snapshots fall back to a bounded full scan. With a persistence
adapter that implements `scan()`, the entry table reads metadata pages from IndexedDB
instead (see [Paging](#6-paging-and-large-caches)).

## 2. Add the panel

```tsx
import { DevtoolsPanel } from '@blaze-cache/devtools-react';

function App() {
  return (
    <>
      <YourApp />
      <DevtoolsPanel cache={cache} />
    </>
  );
}
```

The panel is a fixed toggle button by default. `Ctrl/Cmd+Shift+K` opens and closes it;
`defaultOpen` starts expanded, `position` moves it to the bottom-left, `caches={[...]}`
adds a selector for several instances, and `crossTab={{ namespace }}` enables cross-tab
aggregation while the panel is open. A production build renders nothing unless you pass
`enabled: true` explicitly.

![Blaze Cache devtools overview](../assets/devtools-overview.png)

## 3. Tabs and actions

| Tab         | What it shows                                                           | What you can do                                                     |
| ----------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Overview    | hits/misses/hit rate, size/capacity, evictions/expirations, flush state | Refresh, Prune, Clear, Reset stats, Invalidate by tag               |
| Entries     | one metadata page: key, size, TTL countdown, tags, value inspector      | Set (JSON/text, TTL, tags), Inspect, Touch, Edit, Delete, Load more |
| Events      | oldest-first feed with tab/client attribution                           | Filter by event type                                                |
| Persistence | enabled, pending, flushes, records written, errors, rotations           | Flush, Hydrate, Rotate generation                                   |

![Blaze Cache devtools entries and inspector](../assets/devtools-entries.png)

![Blaze Cache devtools events feed](../assets/devtools-events.png)

`Clear`, `Prune` and `Rotate` ask for confirmation first. Every action calls the cache's
own method (`cache.set`, `cache.invalidateTags`, `cache.persistence.rotate`, …), which means
0.4.0's multi-tab sync broadcasts the change with this tab's `clientId` and peer tabs see
an ordinary remote mutation. The event feed then shows the resulting event attributed to
this tab.

Persistence actions fail loudly with a visible message when the cache was created with
`persistence: false` — no "flushed" success message for a memory-only cache.

## 4. Cross-tab aggregation

Pass `crossTab` to aggregate other open tabs of the same origin while the panel is open.
The channel is `blaze-cache:devtools:${namespace}` — separate from 0.4.0's sync channel, so
devtools traffic can never be mistaken for a mutation.

```tsx
<DevtoolsPanel cache={cache} crossTab={{ namespace: 'my-app', maxTabs: 8 }} />
```

![Blaze Cache devtools cross-tab overview](../assets/devtools-crosstab.png)

- **Lifecycle:** opening the panel announces `hello`; closing or `pagehide` sends `bye`.
  Remote tabs show their bounded `tab-state` summary (metadata + summaries only — every
  message is interpretable without a value).
- **`maxTabs`** (default 8): tabs beyond the cap are counted as overflow, never queued.
- **Targeted actions:** selecting a remote tab makes mutations address that tab
  (`targetTab`); raw values never cross tabs, and reads come from the received summary.
- **Staleness:** cross-tab actions carry HLC stamps; a receiver drops an action stamped
  behind its clock.
- **Cost:** the channel exists only while the panel is open and `crossTab` is set. With it
  omitted, the panel stays single-tab and zero-cost by default.

## 5. Headless hook

Apps with their own UI can skip the panel entirely:

```tsx
import { useDevtools } from '@blaze-cache/devtools-react';

function Inspector({ cache }) {
  const { snapshot, events, actions, rows, nextCursor, loadMore, refresh } = useDevtools({
    caches: [cache],
  });

  return (
    <button onClick={() => refresh()}>
      {snapshot?.payload.stats.hits ?? 0} hits · {rows.length} rows · {events.length} events
    </button>
  );
}
```

`useDevtools()` returns `{ caches, selected, snapshot, events, actions, rows, nextCursor,
loading, error, tabs, hiddenTabs, targetTab, attach, detach, select, selectTab, refresh,
loadMore }`. Pass `crossTab: { namespace, maxTabs? }` to enable aggregation; omit it for the
single-tab zero-cost default. The `caches` prop is diffed by object identity, so an inline
array literal is safe. `DevtoolsStore` is exported too for non-React consumers; its
`getState`/`subscribe` identities are stable for `useSyncExternalStore`.

### Production and privacy

- `isDevtoolsEnabled(explicit)` lets an explicit `enabled` win; otherwise `import.meta.env.PROD`
  turns the panel off. A disabled panel renders `null` and the hook attaches **no** listeners.
- Redacted keys (`authorization`, `token`, `cookie`, …) appear as `[redacted]` and have no
  per-key action buttons — the label is not a usable cache key.
- The inspector renders a `ValueSummary`, never the live by-reference value. Reading the raw
  value happens only when you click "Edit" in the entry table, which then submits through
  `actions.set()`.
- The panel makes no network calls and does not persist snapshots.

## 6. Paging and large caches

The entry table reads pages, not the whole cache:

1. If the cache's persistence adapter implements `CachePersistence.scan()`, the store calls
   `cache.persistence.scan({}, { cursor, limit })`. Rows are **metadata only** (`key`, `tags`,
   `ttlMs`, `expiresAt`, `size`) — stored values are never structured-cloned for a page.
   `nextCursor` is an opaque last-key anchor; "Load more" resumes after it, and a mutation
   of the anchor key does not reset it.
2. Otherwise the panel falls back to the bounded snapshot (`maxEntries`, default 100). The
   "Load more" button is hidden because the snapshot cannot page.

When `scan()` is present, the snapshot is built with `noEntries: true`: stats and
persistence counters still come from it, but neither `query()` nor `entries()` is asked for
the cache contents. That is what keeps a 100k-row cache from becoming a 100k-row UI array.

## 7. Running the examples

All seven Vite examples render the panel behind a dev-only flag:

```sh
pnpm dev:devtools                     # core example with VITE_DEVTOOLS=true
VITE_DEVTOOLS=true pnpm dev:axios     # any other example, opted in via the flag
```

The gate is `import.meta.env.DEV && (VITE_DEVTOOLS === 'true' || MODE === 'devtools')`. A
production build can never enable it via that expression, and the package's own `PROD` gate
is a second independent guard.

## 8. Performance

Measured on a 2026-05-13 M4 Max / Node v24, 100k entries, default budget (see
[`RESULTS.md`](../benchmarks/RESULTS.md)):

- **Detached** (no devtools attached): at baseline — the zero-cost guarantee holds.
- **Attached, panel open** (`--devtools`): ~1.9 µs per cache event, dominated by React
  rendering. Reads emit `hit`/`miss` too, so read-heavy workloads pay that cost on reads;
  event-free operations (`flush`, hydration) stay at noise. The measurement is opt-in
  (`pnpm --filter blaze-cache-browser-bench bench -- --devtools`) and never a default CI gate.
- **Mitigations in place:** cadence coalescing (250 ms), feed/ring cap (500), virtualized
  rows, idle-sliced snapshot summarization (`snapshotAsync` / `buildSnapshotAsync`).

## 9. Frozen API surface

As of 0.5.0-beta.3 the devtools surface is frozen; later 0.5.x changes are fixes only. The
frozen surface is: `@blaze-cache/devtools` `attach/detach/dispose/list/onEvent`,
`DevtoolsHandle.snapshot/snapshotAsync/events/actions`, `buildSnapshot/buildSnapshotAsync`,
`EventFeed`, `CrossTabNetwork`, protocol/transport/summarizer helpers, and the
`@blaze-cache/core/shared` re-exports; `@blaze-cache/devtools-react` `DevtoolsPanel`,
`useDevtools`, `DevtoolsStore`, and the panel/hook options documented above.

## Troubleshooting

| Symptom                                     | Cause / fix                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Panel renders nothing in a built app        | Expected: dev-only by default. Use a dev server, or pass `enabled: true` deliberately.       |
| `flush()` reports "persistence is disabled" | The cache was created with `persistence: false`; attach an adapter first.                    |
| Entry table shows no "Load more"            | The adapter has no `scan()`; the panel is using the bounded snapshot fallback.               |
| Keys appear as `[redacted]`                 | The key matched a secret pattern. Use a non-sensitive key if you need to act on that row.    |
| A panel action did not reach other tabs     | Check `multiTab: { enabled: true }` on the cache; panel actions use the cache's normal path. |
| Shortcut does not fire while typing         | Intentional — shortcuts are ignored in inputs, textareas, selects and contenteditable nodes. |
