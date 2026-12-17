/**
 * The imperative helpers: the three verbs a cache-backed UI reaches for from an event
 * handler — write, invalidate, persist — as stable callbacks over the provider's cache.
 *
 * @packageDocumentation
 */

import { useCallback, useMemo, useRef } from 'react';
import { purgeKind } from '@blaze-cache/integration-core';
import type { SetOptions } from '@blaze-cache/core';

import { useBlazeCache } from './context.js';

/**
 * Writes `value` at `key` — a stable callback, safe to hand to a memoized child.
 *
 * Hook-level `options` (tags, TTL) are read at call time, so passing a fresh inline
 * object each render neither re-creates the callback nor loses the latest values.
 *
 * A write that throws is reported through the provider's `onError` (with source
 * `'imperative'`) rather than rethrown: these callbacks run in event handlers, where a
 * swallowed failure would otherwise vanish into React's error path.
 *
 * @example
 * ```tsx
 * const save = useBlazeSet<string>(resolveKey(['react', 'draft']), {
 *   tags: ['react:draft'],
 *   ttlMs: 60_000,
 * });
 * save(nextDraft);
 * ```
 */
export function useBlazeSet<V = any>(key: string, options?: SetOptions): (value: V) => void {
  const { cache, onError } = useBlazeCache<V>();

  const optionsRef = useRef(options);
  optionsRef.current = options;

  return useCallback(
    (value: V) => {
      try {
        cache.set(key, value, optionsRef.current);
      } catch (error) {
        onError(error, 'imperative');
      }
    },
    [cache, key, onError],
  );
}

/** The four ways {@link useBlazeInvalidate} can drop data — one object, one cache. */
export interface BlazeInvalidators {
  /** Drop a single key. Returns whether it was there. */
  key(key: string): boolean;
  /** Drop every key carrying these tags. Returns the keys removed. */
  tags(...tags: string[]): string[];
  /**
   * Drop every key under a `<binding>:<feature>` kind (`purgeKind`) — a feature tag never
   * escapes its parent binding, so `kind('react:draft')` cannot touch `react:profile`.
   */
  kind(kind: string): string[];
  /** Drop everything in this cache. */
  all(): void;
}

/**
 * The cache's invalidation surface as stable callbacks: `key`, `tags`, `kind`, `all`.
 *
 * Failures are reported through the provider's `onError` (`'imperative'`) and resolve to
 * an empty result rather than throwing — invalidation runs in handlers that have nowhere
 * to propagate to.
 *
 * @example
 * ```tsx
 * const invalidate = useBlazeInvalidate();
 * invalidate.tags('react:session'); // logout  * invalidate.kind('react:draft');   // every draft feature tag
 * ```
 */
export function useBlazeInvalidate(): BlazeInvalidators {
  const { cache, onError } = useBlazeCache();

  return useMemo<BlazeInvalidators>(() => {
    const attempt = <T>(run: () => T, fallback: T): T => {
      try {
        return run();
      } catch (error) {
        onError(error, 'imperative');
        return fallback;
      }
    };
    return {
      key: (target) => attempt(() => cache.delete(target), false),
      tags: (...tags) => attempt(() => cache.invalidateTags(...tags), []),
      kind: (kind) => attempt(() => purgeKind(cache, kind), []),
      all: () => attempt(() => cache.clear(), undefined),
    };
  }, [cache, onError]);
}

/**
 * A flush of everything pending to storage — `await flush()` after a burst of writes.
 *
 * Returned **as-is**: callers await it, so a storage failure rejects to *them* (a plain
 * `try/catch` works) instead of being folded into the provider's `onError`.
 *
 * @example
 * ```tsx
 * const flush = useBlazeFlush();
 * await flush(); // persistence no-ops on a memory-only cache
 * ```
 */
export function useBlazeFlush(): () => Promise<void> {
  const { cache } = useBlazeCache();
  return useCallback(() => cache.flush(), [cache]);
}
