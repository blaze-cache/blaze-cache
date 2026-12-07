<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/devtools-react</h1>

An optional in-app panel and a headless React hook for Blaze Cache observability. The panel
shows every attached cache, a live event feed, a paged entry table, a value inspector and
the persistence controls — and every action goes through the cache's own mutation path, so
0.4.0's multi-tab sync broadcasts it like any other local write.

## Install

```sh
npm install @blaze-cache/devtools-react @blaze-cache/core
```

React 18 or 19 is a peer dependency. This package uses only `workspace:*` dependencies
inside the monorepo.

## Quick start

```tsx
import { createCache } from '@blaze-cache/core';
import { DevtoolsPanel } from '@blaze-cache/devtools-react';

const cache = await createCache({ indexes: true, persistence: { namespace: 'app' } });

function App() {
  return (
    <>
      <YourApp />
      {/* Dev-only by default: renders nothing in an import.meta.env.PROD build. */}
      <DevtoolsPanel cache={cache} />
    </>
  );
}
```

The panel starts as a small toggle button. `Ctrl/Cmd+Shift+K` toggles it (Meta on macOS,
Control elsewhere); pass `shortcut` to change it, or `defaultOpen` to start expanded.

### Several caches

```tsx
<DevtoolsPanel caches={[httpCache, imageCache]} position="bottom-left" />
```

The selector lists every attached instance with its label, size and capacity.

### Production

`DevtoolsPanel` checks `import.meta.env.PROD` itself and renders **nothing** unless you
pass `enabled: true` explicitly:

```tsx
<DevtoolsPanel cache={cache} enabled={import.meta.env.DEV && flag} />
```

`useDevtools({ enabled: false })` attaches no listeners at all — no event feed, no
snapshots, no timers. Turning `enabled` off at runtime detaches everything and restores
the cache's original drop-log state.

## Headless hook

Build your own UI on the same state and actions:

```tsx
import { useDevtools } from '@blaze-cache/devtools-react';

function MyPanel({ cache }) {
  const { caches, selected, snapshot, events, actions, rows, attach, detach, select, refresh } =
    useDevtools({ caches: [cache] });

  return <pre>{JSON.stringify(snapshot?.payload.stats, null, 2)}</pre>;
}
```

| Field                                                    | Meaning                                                                       |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `caches`, `selected`                                     | Attached instances and the one the rest of the state refers to.               |
| `snapshot`                                               | Versioned, bounded, redacted snapshot (`stats`, `entries`, `persistence`, …). |
| `events`                                                 | Oldest-first ring buffer of cache events with tab/client attribution.         |
| `rows`, `nextCursor`, `loadMore()`                       | One metadata page at a time for an entry table.                               |
| `actions`                                                | The 12 mutations bound to the selected cache, or `null` when unavailable.     |
| `tabs`, `hiddenTabs`, `targetTab`                        | Cross-tab aggregation state (`crossTab` option); empty/zero/null when off.    |
| `attach` / `detach` / `select` / `selectTab` / `refresh` | Imperative controls (attach is idempotent per cache).                         |

The hook's `caches` prop is diffed by **object identity**, so an inline array literal does
not cause re-attach churn. `DevtoolsStore` is exported for non-React consumers and for
tests; `useDevtools()` is a thin `useSyncExternalStore` binding over it.

## Cross-tab aggregation

```tsx
<DevtoolsPanel cache={cache} crossTab={{ namespace: 'my-app', maxTabs: 8 }} />
```

While open, the panel joins `blaze-cache:devtools:${namespace}` (separate from 0.4.0 cache
sync). It announces `hello`/`bye`, publishes bounded `tab-state` summaries, and can target
mutations at a selected remote tab. Tabs beyond `maxTabs` (default 8) are counted as
overflow, never queued. Omit `crossTab` to keep the single-tab zero-cost default.

## Actions and safety

`clear`, `rotate` and `prune` ask for confirmation before doing anything. The value editor
reads the raw by-reference value only after an explicit "Edit" click — every other render
uses the redaction-aware summarizer from `@blaze-cache/devtools`. Redacted table rows have
no per-key action buttons, because `[redacted]` is a label, not a cache key.

| Tab         | Actions                                                             |
| ----------- | ------------------------------------------------------------------- |
| Overview    | Refresh, Prune, Clear, Reset stats, Invalidate by tag               |
| Entries     | Set (JSON/text, TTL, tags), Inspect, Touch, Edit, Delete, Load more |
| Events      | Filter by event type                                                |
| Persistence | Flush, Hydrate, Rotate generation                                   |

## Paged disk reads

When the cache's persistence adapter implements `scan()`, the entry table reads metadata
pages straight from IndexedDB: no `value` blob is cloned and no 100k-row array is built.
The snapshot then skips its own entry rows (`noEntries: true`) and supplies only stats and
persistence counters. Adapters without `scan()` keep working unchanged — the panel falls
back to the bounded snapshot and hides the "Load more" control.

This is also what makes a **tiered** cache (`persistence: { tiered: true }`) cheap to
inspect: its startup hydrate is metadata-only, so `stats().metadata` counts indexed rows
while `restored` stays `0`, and the entry table pages the same rows through `scan()` without
ever loading values it does not display.

## Testing

Three layers, run together by `pnpm --filter @blaze-cache/devtools-react test`:

```sh
pnpm --filter @blaze-cache/devtools-react test:unit  # node:test: store, gates, SSR markup
pnpm --filter @blaze-cache/devtools-react test:dom   # Vitest + Testing Library in jsdom
```

The DOM suite uses Vitest's Jest-compatible `describe`/`it`/`expect`/`vi` API with React
Testing Library and `user-event`, so it clicks the real toggle, types into the Set form,
confirms destructive actions and verifies that a text write reaches both the cache and the
paged entry table. `vitest.config.ts` restricts it to `*.dom.test.tsx`; the headless
`node:test` suite keeps running in its own lane.

## Development

In this repository:

```sh
pnpm dev:devtools        # core example with VITE_DEVTOOLS=true
VITE_DEVTOOLS=true pnpm dev:axios   # any other example, opted in via the flag
```

`VITE_DEVTOOLS=true` or `--mode devtools` enables the panel in a dev server; a production
build never includes it.
