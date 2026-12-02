/**
 * The headless hook: all of the store's state, none of the panel's UI.
 *
 * Apps that want their own inspector can use this alone. The panel itself is a thin
 * rendering of exactly the same hook, so there is no second source of truth.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { DevtoolsCacheLike, DevtoolsHandle } from '@blaze-cache/devtools';

import { DevtoolsStore } from './store.js';
import type { DevtoolsStoreOptions, DevtoolsStoreState } from './store.js';

export interface UseDevtoolsOptions extends DevtoolsStoreOptions {
  /** Instances to attach automatically. Diffed by object identity, not array identity. */
  caches?: DevtoolsCacheLike[];
}

export interface UseDevtoolsResult extends DevtoolsStoreState {
  attach(cache: DevtoolsCacheLike, options?: { label?: string }): string;
  detach(target: string | DevtoolsCacheLike | DevtoolsHandle): number;
  select(cacheId: string): void;
  /** Inspects a remote tab (`null` returns to this tab); no-op when aggregation is off. */
  selectTab(tabId: string | null): void;
  refresh(): void;
  /** Applies a mutation, flushes pending writes, then refreshes — use for panel actions. */
  commit(action: () => void | Promise<void> | undefined): void;
  loadMore(): void;
}

export function useDevtools(options: UseDevtoolsOptions = {}): UseDevtoolsResult {
  const {
    caches: propCaches,
    enabled,
    label,
    maxEvents,
    maxEntries,
    refreshMs,
    crossTab,
  } = options;
  const storeRef = useRef<DevtoolsStore | null>(null);
  if (storeRef.current === null || storeRef.current.disposed) {
    storeRef.current = new DevtoolsStore({
      enabled,
      label,
      maxEvents,
      maxEntries,
      refreshMs,
      crossTab,
    });
  }
  const store = storeRef.current;
  // Three stable functions — the store owns the state, React only observes it.
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);

  useEffect(() => {
    store.configure({ enabled, label, maxEvents, maxEntries, refreshMs, crossTab });
  }, [store, enabled, label, maxEvents, maxEntries, refreshMs, crossTab]);

  useEffect(() => {
    if (propCaches === undefined) return;
    const known = new Set(store.cachedObjects());
    const incoming = new Set(propCaches);
    for (const cache of known) {
      if (!incoming.has(cache)) store.detach(cache);
    }
    for (const cache of propCaches) {
      if (!known.has(cache)) store.attach(cache);
    }
  }, [store, propCaches]);

  // `release`, not `dispose`: StrictMode's simulated unmount must leave the store usable
  // for the immediately following mount with the same ref.
  useEffect(() => () => store.release(), [store]);

  return useMemo(
    () => ({
      ...state,
      attach: (cache, opts) => store.attach(cache, opts),
      detach: (target) => store.detach(target),
      select: (cacheId) => store.select(cacheId),
      selectTab: (tabId) => store.selectTab(tabId),
      refresh: () => {
        void store.refresh();
      },
      commit: (action) => {
        void store.commit(action);
      },
      loadMore: () => {
        void store.loadMore();
      },
    }),
    [store, state],
  );
}
