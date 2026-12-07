/**
 * The devtools browser-test harness: one query-driven page that mounts the **real**
 * `DevtoolsPanel` over a **real** wasm cache, so the suites assert against the panel a
 * user would see rather than a mock.
 *
 * Query parameters:
 *
 *   ns=<name>          cross-tab namespace → passes `crossTab` (also the persistence
 *                      namespace when `persistence=1`)
 *   maxTabs=<n>        caps tracked remote tabs (the cap suite)
 *   open=0             start collapsed (default: open)
 *   enabled=true|false explicit `enabled` prop; **absent** leaves the automatic gate to
 *                      answer — which is exactly what the production suite asserts
 *                      against (dev `PROD` false → on, built bundle `PROD` true → off)
 *   persistence=1      create the cache with an IndexedDB persistence adapter
 *   tiered=1           tiered offline storage: implies `persistence=1` (same namespace)
 *                      and switches on the core cross-tab channel with it, so the tiered
 *                      suite can assert the default invalidation-only propagation —
 *                      tombstones and versions, never a value payload
 *
 * `window.__harness` is the test seam: the cache, the headless action bundle, this tab's
 * id (for `targetTab` addressing), a raw-channel poster for stale-drop fixtures, and
 * `createCache` for a second headless instance (the hydrate suite).
 *
 * Two deliberate choices:
 *
 * - The harness attaches with **no** options before the panel does. `attach()` only
 *   refuses a re-attach whose *defined* options differ, so harness and panel share one
 *   registry handle — one feed, one action bundle, no double-subscribe.
 * - Persistence uses a 60 s `debounceMs`: the default 400 ms auto-flush would race every
 *   flush/pending assertion. An explicit `flush()` (panel button or action) ignores the
 *   debounce, so the suites test the flush *they* triggered.
 */
import { createCache } from '@blaze-cache/core';
import { DEVTOOLS_PROTOCOL, TAB_ID, attach } from '@blaze-cache/devtools';
import { DevtoolsPanel } from '@blaze-cache/devtools-react';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

const params = new URLSearchParams(window.location.search);
const namespace = params.get('ns');
const maxTabs = Number(params.get('maxTabs') ?? '');
const enabledParam = params.get('enabled');
const persistence = params.get('persistence') === '1';
const tiered = params.get('tiered') === '1';

const crossTab =
  namespace === null
    ? undefined
    : { namespace, ...(Number.isFinite(maxTabs) && maxTabs > 0 ? { maxTabs } : {}) };

const cache = await createCache({
  capacity: 64,
  ...(persistence || tiered
    ? {
        persistence: {
          namespace: namespace ?? 'harness',
          debounceMs: 60_000,
          ...(tiered ? { tiered: true } : {}),
        },
      }
    : {}),
  // Tiered mode's cross-tab contract is opt-in like any other: with it on, the sync
  // strategy defaults to `invalidate` (tombstones, never payloads) — what the tiered
  // suite asserts. Non-tiered harness pages keep the channel off, exactly as before.
  ...(tiered ? { multiTab: { enabled: true } } : {}),
});

// One handle for harness and panel — see the doc comment above.
const handle = attach(cache);

const host = document.createElement('div');
host.id = 'harness-root';
document.body.appendChild(host);
flushSync(() =>
  createRoot(host).render(
    createElement(DevtoolsPanel, {
      cache,
      ...(enabledParam === null ? {} : { enabled: enabledParam === 'true' }),
      defaultOpen: params.get('open') !== '0',
      ...(crossTab === undefined ? {} : { crossTab }),
    }),
  ),
);

// Seeded after the panel attached, so the feed and the first snapshot see these events.
// `auth:token` matches the redaction deny-list — its row must never show the raw key.
cache.set('user:42', { name: 'Ada', role: 'admin' }, { tags: ['user'] });
cache.set('auth:token', 'super-secret-token-value', { tags: ['auth'] });
cache.get('user:42'); // one hit for the hit-rate card and the feed

window.__harness = {
  /** Set once the cache exists and the panel has mounted (tests wait on it). */
  ready: true,
  tabId: TAB_ID,
  namespace,
  cache,
  actions: handle.actions(),
  DEVTOOLS_PROTOCOL,
  /** A second headless cache (hydrate suite): same or another persistence namespace. */
  async createCache(options) {
    const extra = await createCache(options);
    const extraHandle = attach(extra);
    return { cache: extra, actions: extraHandle.actions() };
  },
  /** Posts one raw envelope on this namespace's channel (stale-drop fixtures). */
  postRaw(envelope) {
    if (namespace === null) throw new Error('postRaw needs ?ns=<name>');
    const channel = new BroadcastChannel(`blaze-cache:devtools:${namespace}`);
    channel.postMessage(envelope);
    channel.close();
  },
};
