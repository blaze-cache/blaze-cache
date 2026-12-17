/**
 * `<BlazeProvider>`: one cache, one error sink, for a React subtree.
 *
 * The provider never touches wasm at module scope — and, when it creates the cache itself,
 * it defers even the *import* of `@blaze-cache/core`'s runtime root to the moment the
 * effect runs. A server render therefore never reaches core at all, and an app that passes
 * its own `cache` never bundles core through this package.
 *
 * @packageDocumentation
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { BlazeCache, BlazeCacheOptions } from '@blaze-cache/core';

/** Where a failure came from, for a provider-level `onError`. */
export type BlazeErrorSource = 'createCache' | 'listener' | 'view' | 'hook' | 'imperative';

/** Receives failures the bindings would otherwise report to `console.error`. */
export type BlazeErrorHandler = (error: unknown, source: BlazeErrorSource) => void;

/** What every hook in this package reads from context. */
export interface BlazeContextValue<V = any> {
  /** The cache this subtree reads and writes. */
  readonly cache: BlazeCache<V>;
  /**
   * Stable dispatcher for the provider's current `onError` — reading `.current` at call
   * time means a handler passed as an inline arrow is still the one that runs, without
   * churning the context value (and re-rendering every consumer) on each provider render.
   */
  readonly onError: BlazeErrorHandler;
}

/**
 * Supplies the cache to every hook beneath it.
 *
 * Pass either a ready-made `cache` or a `createCache` factory/options object; with the
 * latter, `children` render once `fallback` (default `null`) until the async creation
 * resolves. Creation runs **once, on mount** — pass a new `key` above the provider to
 * start over with a different cache.
 *
 * @example
 * ```tsx
 * const cache = await createCache({ wasm, persistence: false });
 * <BlazeProvider cache={cache} onError={(error, source) => report(error, source)}>
 *   <App />
 * </BlazeProvider>
 * ```
 */
export interface BlazeProviderProps<V = any> {
  /** A cache that already exists. Wins over `createCache`. */
  cache?: BlazeCache<V>;
  /**
   * Either the options for `createCache`, or a factory that returns one — created in an
   * effect, never at module scope.
   */
  createCache?: BlazeCacheOptions | (() => Promise<BlazeCache<V>>);
  /** Reported instead of thrown/`console.error` for failures under this provider. */
  onError?: BlazeErrorHandler;
  /** Rendered while `createCache` is still resolving. Defaults to `null`. */
  fallback?: ReactNode;
  children?: ReactNode;
}

const BlazeContext = createContext<BlazeContextValue<any> | null>(null);

export function BlazeProvider<V = any>(props: BlazeProviderProps<V>): ReactNode {
  const { cache, createCache, fallback = null, children } = props;

  const onErrorRef = useRef<BlazeErrorHandler | undefined>(props.onError);
  onErrorRef.current = props.onError;

  const [created, setCreated] = useState<BlazeCache<V> | null>(null);
  // Stored wrapped so a rejection whose reason is `undefined` still fails visibly.
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);

  // One dispatcher for the provider's lifetime: it reads the *current* handler at call
  // time (so an inline arrow still runs), falls back to the multiplexer's console default
  // when none was supplied, and survives a handler that itself throws.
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
    if (cache !== undefined || createCache === undefined) return;
    let cancelled = false;

    // Dynamic, not static: nothing loads core's wasm-backed root unless this provider is
    // actually asked to build a cache — and a server render, where effects never run,
    // never even asks.
    const start =
      typeof createCache === 'function'
        ? createCache()
        : import('@blaze-cache/core').then((core) => core.createCache<V>(createCache));

    start.then(
      (next) => {
        if (!cancelled) setCreated(next);
      },
      (error) => {
        if (cancelled) return;
        if (onErrorRef.current !== undefined) dispatch(error, 'createCache');
        else setFailure({ error });
      },
    );

    return () => {
      cancelled = true;
    };
    // Deliberately mount-only: rebuilding a cache on every prop change would silently
    // orphan every subscription under it, so neither the factory nor its options are
    // dependencies here. Pass a new `key` above the provider to start over.
  }, []);

  // Every hook above runs on *every* render — including the fallback renders before the
  // cache exists — so the context value's memo must sit before any early return, or the
  // post-creation render would run one hook more than the fallback render did.
  const effective = cache ?? created;
  const value = useMemo<BlazeContextValue<V> | null>(
    () => (effective === null ? null : { cache: effective, onError: dispatch }),
    [effective, dispatch],
  );

  if (failure !== null) throw failure.error;

  if (effective === null || value === null) {
    if (createCache === undefined) {
      throw new Error(
        '[blaze-cache] <BlazeProvider> needs either a `cache` instance or a `createCache` ' +
          'factory/options object.',
      );
    }
    return fallback;
  }

  return createElement(BlazeContext.Provider, { value }, children);
}

/**
 * The provider's cache and error dispatcher for the current subtree.
 *
 * @throws when there is no `<BlazeProvider>` above — a hook that silently used no cache
 *   would fail far from its cause.
 */
export function useBlazeCache<V = any>(): BlazeContextValue<V> {
  const value = useContext(BlazeContext);
  if (value === null) {
    throw new Error(
      '[blaze-cache] this hook must be rendered inside <BlazeProvider> — no cache was ' +
        'found in context.',
    );
  }
  return value as BlazeContextValue<V>;
}
