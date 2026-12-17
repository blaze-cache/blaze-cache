/**
 * The value hooks: `useBlazeValue` (reactive) and `useBlazePeek` (a plain read).
 *
 * Both read **through the snapshot overlay** — `readThrough` for the client, `readRestored`
 * for `getServerSnapshot` — so a server render that only ever saw restored records and the
 * client's hydration pass return the same value, which is the entire point of the snapshot
 * bridge: no hydration mismatch, no post-hydration flicker.
 *
 * @packageDocumentation
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';
import { subscribeValue, type ViewErrorSource } from '@blaze-cache/integration-core';
import { readRestored, readThrough } from '@blaze-cache/integration-core/snapshot';

import { useBlazeCache } from './context.js';

/** Options for {@link useBlazeValue}. */
export interface UseBlazeValueOptions {
  /**
   * Coalescing window for change notifications — `0` (default) batches a synchronous burst
   * into one microtask, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /**
   * Reported when this subscription's delivery throws. Falls back to the provider's
   * `onError`, then to `console.error` — a failing hook never takes its peers down.
   */
  onError?: (error: unknown) => void;
}

/**
 * The live value at `key`, re-rendering when (and only when) it changes.
 *
 * Built on `useSyncExternalStore` over the **shared** subscription multiplexer: a page with
 * three providers and fifty of these hooks still holds exactly one wildcard listener on the
 * cache, and the last unmount removes it.
 *
 * Snapshots are the cache's **live reference** — never cloned, never proxied — so
 * `Object.is` comparison bails out of re-renders and a memoized child sees a stable prop.
 * The subscription uses `peek`, so StrictMode's double render cannot move the hit rate or
 * influence who gets evicted.
 *
 * On a **tiered** cache this reads memory only: a value that lives solely on disk reads as
 * `undefined`. Use {@link useBlazeAsyncValue} when disk is part of the contract.
 *
 * @example
 * ```tsx
 * const user = useBlazeValue<User>(resolveKey(['react', 'user', id]));
 * if (user === undefined) return <Skeleton />;
 * return <Profile user={user} />; // the cache's own object, by reference
 * ```
 */
export function useBlazeValue<V = any>(key: string, options?: UseBlazeValueOptions): V | undefined {
  const { cache, onError } = useBlazeCache<V>();
  const throttleMs = options?.throttleMs;

  // Read at delivery time so an inline arrow does not re-subscribe (and re-read) on every
  // render — the subscription itself stays stable for as long as the key does.
  const localOnError = options?.onError;
  const localOnErrorRef = useRef(localOnError);
  localOnErrorRef.current = localOnError;

  const handleError = useCallback(
    (error: unknown, source: ViewErrorSource) => {
      const handler = localOnErrorRef.current;
      if (handler === undefined) onError(error, source);
      else handler(error);
    },
    [onError],
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeValue<V>(cache, key, onStoreChange, { throttleMs, onError: handleError }),
    [cache, key, throttleMs, handleError],
  );

  // Cache first, restored snapshot second — the value the app should render after
  // hydration, and a reference that stays stable while nothing observable changed.
  const getSnapshot = useCallback(() => readThrough<V>(cache, key), [cache, key]);

  // Overlay only, never the live cache: what the *server* saw. On the client's hydration
  // pass this reads the very record `restoreSnapshot` staged, so it is the same value
  // `getSnapshot` returns immediately afterwards — no mismatch, no extra render.
  const getServerSnapshot = useCallback(() => readRestored<V>(cache, key), [cache, key]);

  return useSyncExternalStore<V | undefined>(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * The value at `key` **without subscribing** — a side-effect-free read for a first render,
 * a branch that must not re-render, or an event handler.
 *
 * Reads through the restored snapshot exactly like {@link useBlazeValue}, so it agrees with
 * what the reactive hook would show; it simply does not re-render when the value changes.
 *
 * @example
 * ```tsx
 * const cached = useBlazePeek<string>(key); // never triggers a render
 * ```
 */
export function useBlazePeek<V = any>(key: string): V | undefined {
  const { cache } = useBlazeCache<V>();
  return readThrough<V>(cache, key);
}
