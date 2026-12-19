'use client';

/**
 * `<BlazeCacheProvider>`: the App Router entry point.
 *
 * The cache is **created in an effect on the client only**. Until it exists, every hook
 * beneath the provider reads a {@link SnapshotWindow} seeded with `initialSnapshot` — the
 * plain records the server component passed through `makeSnapshotFromRecords`. That is
 * what makes the two passes identical: the server rendered from staged records, the
 * client's hydration pass reads the very same records, and only then does the real wasm
 * cache appear (already hydrated from IndexedDB), receive the snapshot and the queued
 * writes, and take over in a single commit.
 *
 * Nothing here imports `@blaze-cache/core` statically: the root entry — and every file in
 * this package — is wasm-free at module scope, so a server render of these client
 * components never reaches the binary or IndexedDB.
 *
 * @example
 * ```tsx
 * // app/todos/page.tsx (server component)
 * import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';
 *
 * const records = await loadTodos();
 * return (
 *   <BlazeCacheProvider initialSnapshot={makeSnapshotFromRecords(records)}>
 *     <TodoList />
 *   </BlazeCacheProvider>
 * );
 * ```
 *
 * @packageDocumentation
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { BlazeCache, BlazeCacheOptions } from '@blaze-cache/core';
import { BlazeProvider, type BlazeErrorHandler } from '@blaze-cache/react';
import { restoreSnapshot } from '@blaze-cache/integration-core/snapshot';

import { SnapshotWindow } from './window.js';

/**
 * `true` once the snapshot restore **and** the IndexedDB hydrate have both been applied
 * and reconciled onto the real cache — i.e. the swap has happened and every read now
 * answers from live data.
 *
 * `null` outside a provider, so {@link useBlazeHydrated} can tell "no provider" from
 * "not yet hydrated".
 */
const HydratedContext = createContext<boolean | null>(null);

/** Props for {@link BlazeCacheProvider}. */
export interface BlazeCacheProviderProps<V = any> {
  /**
   * The server's records: `makeSnapshotFromRecords(...)`'s output (or its parsed JSON),
   * passed straight through from an App Router server component or route handler.
   *
   * Omit it for a page with nothing to bridge — the client simply starts from
   * IndexedDB (or empty).
   */
  initialSnapshot?: unknown;
  /**
   * Options for the client-side `createCache`, or a factory that returns one. Defaults to
   * `createCache({})` — persistence on, the standard browser setup.
   *
   * Creation runs **once, on mount**, in an effect: pass a new `key` above the provider
   * to start over.
   */
  createCache?: BlazeCacheOptions | (() => Promise<BlazeCache<V>>);
  /**
   * A cache that already exists. Wins over `createCache` — the escape hatch for tests
   * and for apps that manage the cache themselves. The snapshot and the queued writes
   * are still applied to it on mount, exactly as they would be to a created one.
   */
  cache?: BlazeCache<V>;
  /** Reported instead of thrown/`console.error` for failures under this provider. */
  onError?: BlazeErrorHandler;
  children?: ReactNode;
}

/**
 * Supplies one cache to the subtree: a snapshot window for the server render and the
 * hydration pass, the real wasm cache from the first effect onward.
 *
 * @throws the creation failure during render when no `onError` was given (the same
 *   contract as React's own error-throwing providers).
 */
export function BlazeCacheProvider<V = any>(props: BlazeCacheProviderProps<V>): ReactNode {
  const { initialSnapshot, createCache: creation, cache: prepared, onError, children } = props;

  // Read at call time so an inline arrow is still the handler that runs, without
  // re-rendering the provider (and every consumer) on each render.
  const onErrorRef = useRef<BlazeErrorHandler | undefined>(onError);
  onErrorRef.current = onError;

  // One window per provider instance — no module singleton anywhere on this path, which
  // is what keeps two concurrent server renders (or two tests) from ever sharing records.
  const [window] = useState(() => new SnapshotWindow<V>(initialSnapshot));
  const [real, setReal] = useState<BlazeCache<V> | null>(null);
  const [hydrated, setHydrated] = useState(false);
  // Stored wrapped so a rejection whose reason is `undefined` still fails visibly.
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);

  const dispatch = useCallback<BlazeErrorHandler>((error, source) => {
    const report = onErrorRef.current;
    if (report === undefined) {
      console.error(`[blaze-cache] ${source} failed`, error);
      return;
    }
    try {
      report(error, source);
    } catch (reportingFailed) {
      console.error('[blaze-cache] onError handler failed while reporting', reportingFailed);
    }
  }, []);

  useEffect(() => {
    // Dynamic, not static: core's wasm-backed root is only ever reached from this effect,
    // so a server render — where effects never run — never even asks for it.
    const start =
      prepared !== undefined
        ? Promise.resolve(prepared)
        : typeof creation === 'function'
          ? creation()
          : import('@blaze-cache/core').then((core) => core.createCache<V>(creation ?? {}));

    let cancelled = false;
    start.then(
      (cache) => {
        // StrictMode's first mount was cleaned up before its creation settled: leave the
        // queue intact for the second attempt rather than replaying into a cache no hook
        // will ever see.
        if (cancelled) return;
        try {
          // Insert-if-absent, so data IndexedDB already held wins over the rendered
          // snapshot — then the app's own pre-swap writes, which are newer than both.
          restoreSnapshot(cache, window.toSnapshot());
          window.replay(cache);
          setReal(cache);
          setHydrated(true);
        } catch (error) {
          window.settle(error);
          if (onErrorRef.current !== undefined) dispatch(error, 'createCache');
          else setFailure({ error });
        }
      },
      (error) => {
        if (cancelled) return;
        window.settle(error);
        if (onErrorRef.current !== undefined) dispatch(error, 'createCache');
        else setFailure({ error });
      },
    );

    return () => {
      // Deliberately *not* an abandonment of the queue: the pending writes stay staged so
      // StrictMode's second mount replays them, exactly as a first mount would.
      cancelled = true;
    };
    // Mount-only: rebuilding the cache on every prop change would orphan every
    // subscription under it. Pass a new `key` above the provider to start over.
  }, []);

  if (failure !== null) throw failure.error;

  // One cast, at the boundary: `BlazeCache` is a class, so the facade is nominal. From
  // here on every hook sees a `BlazeCache` and never learns which one it got.
  const effective = (real ?? window) as unknown as BlazeCache<V>;

  return createElement(
    HydratedContext.Provider,
    { value: hydrated },
    createElement(BlazeProvider<V>, { cache: effective, onError: dispatch }, children),
  );
}

/**
 * `true` once this provider has swapped the snapshot window for the real cache — the
 * snapshot restore, the IndexedDB hydrate and the queued writes are all applied.
 *
 * Gate anything that depends on *live* data (a write made in an earlier session, a value
 * IndexedDB holds but the snapshot did not) behind it; everything the server rendered is
 * already readable before it flips.
 *
 * @throws when rendered outside a `<BlazeCacheProvider>` — a gate that silently read
 *   `false` everywhere would hide exactly the bug it exists to catch.
 */
export function useBlazeHydrated(): boolean {
  const value = useContext(HydratedContext);
  if (value === null) {
    throw new Error(
      '[blaze-cache] useBlazeHydrated() must be rendered inside <BlazeCacheProvider> — no ' +
        'hydration state was found in context.',
    );
  }
  return value;
}
