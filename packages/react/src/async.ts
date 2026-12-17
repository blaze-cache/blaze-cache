/**
 * The async/tiered value hook: the shared pending/ready/error machine as a React
 * component, with an opt-in Suspense path that works on React 18 and 19 alike.
 *
 * @packageDocumentation
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readAsyncState,
  sameAsyncState,
  subscribeAsyncValue,
  type BlazeAsyncState,
  type ViewErrorSource,
} from '@blaze-cache/integration-core';

import { useBlazeCache } from './context.js';

/** One in-flight suspense attempt for a single key. */
interface Episode {
  /** The very promise every retry re-throws — never rejects, so no boundary sees it. */
  readonly promise: Promise<void>;
  /** `true` once the load settled, whichever way: retries stop suspending after that. */
  settled: boolean;
}

/**
 * Suspense episodes, keyed by cache and then by key — deliberately **outside React**.
 *
 * A component that suspends before its first commit is rebuilt on every retry: its refs
 * and state come back fresh, so a ref-based "already tried" flag would reset and the
 * retry would kick the load again, forever (an already-settled promise resolves, retries,
 * re-kicks — an infinite loop). The episode survives those discarded renders: the first
 * render creates it and starts the load, every retry throws the *same* promise, and a
 * settled episode ends the loop by letting the retry read whatever the load left behind.
 *
 * One episode per key is also the right granularity: components watching the same key
 * suspend and resume together, on one load.
 */
const EPISODES = new WeakMap<object, Map<string, Episode>>();

/**
 * Loads currently in flight, keyed by cache and then by key — also outside React.
 *
 * The shared holder starts its own load the instant an event makes the state `pending`,
 * and the suspending render below starts one too. Without this the same invalidation
 * would fetch twice: the episode therefore **joins** a load that is already running
 * instead of starting a second one.
 *
 * Deliberately record-only — {@link useBlazeAsyncValue}'s loader never returns an
 * existing promise to the holder. The multiplexer's token exists to *discard* a load a
 * newer event superseded; handing it back an older in-flight result would apply exactly
 * the stale value the token is there to reject. Only the episode reads this map, and it
 * uses it solely to learn when to stop suspending, never to apply a result.
 */
const IN_FLIGHT = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Options for {@link useBlazeAsyncValue}. */
export interface UseBlazeAsyncValueOptions<V> {
  /**
   * Reads the value when it is not in memory — the tiered-mode path. Defaults to
   * `cache.getAsync`. Called only while the state is `pending` or `stale`, and its result
   * is discarded if a newer event already superseded it.
   */
  load?: (key: string) => V | undefined | Promise<V | undefined>;
  /**
   * Suspend instead of rendering `pending`: the first load of each `pending` episode is
   * kicked **during render** and thrown as a promise, so a `<Suspense>` boundary owns the
   * waiting (this is the mechanism React 19's `use()` wraps — no `use()` call needed, so
   * it behaves identically on React 18).
   *
   * If that load settles without data the hook renders `pending` rather than suspending
   * forever, and suspends again after the next invalidation. It re-suspends only once per
   * episode, so an absent key can never spin a retry loop. The default loader
   * (`cache.getAsync`) makes the value resident as it resolves, so the retry that follows
   * reads `ready` straight from the cache.
   */
  suspense?: boolean;
  /** Reported when this subscription's delivery throws; falls back to the provider. */
  onError?: (error: unknown) => void;
}

/**
 * The value at `key` as a {@link BlazeAsyncState} — for tiered mode, where the sync
 * hooks only ever see memory (a disk-only value reads as `undefined` through
 * {@link useBlazeValue}).
 *
 * State is shared per (cache, key): two components watching the same key hold one loader
 * and one in-flight request, and a late mount converges immediately instead of waiting
 * for the next mutation. With `suspense: true` the first `pending` of each episode is
 * thrown to the nearest boundary instead of rendered.
 *
 * @example
 * ```tsx
 * const user = useBlazeAsyncValue<User>(resolveKey(['tiered', 'user', id]), {
 *   suspense: true,
 * });
 * ```
 */
export function useBlazeAsyncValue<V = any>(
  key: string,
  options?: UseBlazeAsyncValueOptions<V>,
): BlazeAsyncState<V> {
  const { cache, onError } = useBlazeCache<V>();
  const suspense = options?.suspense ?? false;

  // Both read at call/delivery time so inline option objects stay re-render-safe: the
  // subscription below is rebuilt only when the cache or key actually moves.
  const load = options?.load;
  const loadRef = useRef(load);
  loadRef.current = load;
  const localOnError = options?.onError;
  const localOnErrorRef = useRef(localOnError);
  localOnErrorRef.current = localOnError;

  // One funnel for every load this hook starts or the holder starts through it: it also
  // records the in-flight promise so a suspending render can join it (see IN_FLIGHT).
  const effectiveLoad = useCallback(
    (target: string) => {
      const result = (loadRef.current ?? ((k: string) => cache.getAsync(k)))(target);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as Promise<unknown>).then === 'function'
      ) {
        const promise = result as Promise<unknown>;
        let byKey = IN_FLIGHT.get(cache);
        if (byKey === undefined) {
          byKey = new Map();
          IN_FLIGHT.set(cache, byKey);
        }
        byKey.set(target, promise);
        const forget = (): void => {
          if (byKey?.get(target) === promise) byKey.delete(target);
        };
        void promise.then(forget, forget);
      }
      return result;
    },
    [cache],
  );

  const handleError = useCallback(
    (error: unknown, source: ViewErrorSource) => {
      const handler = localOnErrorRef.current;
      if (handler === undefined) onError(error, source);
      else handler(error);
    },
    [onError],
  );

  // Suspense bookkeeping lives in `EPISODES` (outside React), not in a ref — see there.
  const [slot, setSlot] = useState<{ key: string; state: BlazeAsyncState<V> }>(() => ({
    key,
    state: readAsyncState<V>(cache, key),
  }));

  // Render-phase re-seed: a key swap must show the new key's state, not the old key's,
  // in the very render that asked for it — assigned locally as well, so the suspense
  // decision below judges the new key's state rather than the replaced one.
  let state = slot.state;
  if (slot.key !== key) {
    state = readAsyncState<V>(cache, key);
    setSlot({ key, state });
  }

  useEffect(() => {
    const stop = subscribeAsyncValue<V>(
      cache,
      key,
      (next) => {
        // The episode ended (a value landed or an error settled): the next `pending`
        // must suspend afresh, so drop the marker that would otherwise suppress it.
        if (next.status !== 'pending') EPISODES.get(cache)?.delete(key);
        setSlot((previous) =>
          // Same content under a new object must not schedule a render — the holder's
          // immediate converge-on-subscribe delivery would otherwise cost one every mount.
          previous.key === key && !sameAsyncState(previous.state, next)
            ? { key, state: next }
            : previous,
        );
      },
      { load: effectiveLoad, onError: handleError },
    );
    return stop;
  }, [cache, key, effectiveLoad, handleError]);

  let episode: Episode | undefined;
  if (state.status === 'pending') {
    let episodes = EPISODES.get(cache);
    if (episodes === undefined) {
      episodes = new Map();
      EPISODES.set(cache, episodes);
    }
    episode = episodes.get(key);
    if (suspense && episode === undefined) {
      let resume: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        resume = resolve;
      });
      episode = { promise, settled: false };
      episodes.set(key, episode);
      // Kicked here: a component that suspends before it ever commits runs no effects,
      // so nobody else would start the load. Settling — either way — is what retries.
      //
      // When the shared holder already started one (it kicks the instant an event makes
      // the state `pending`, which is how a mounted key reaches `pending` at all), join
      // it rather than fetching the same key a second time — one invalidation, one load.
      const running = IN_FLIGHT.get(cache)?.get(key);
      void Promise.resolve(running ?? effectiveLoad(key)).then(
        () => {
          (episode as Episode).settled = true;
          resume();
        },
        () => {
          (episode as Episode).settled = true;
          resume();
        },
      );
    }
  } else {
    // Live (or failed) state: the next `pending` for this key is a new episode.
    EPISODES.get(cache)?.delete(key);
  }

  // Thrown only while the episode is in flight, and always the *same* promise: a retry
  // after a discarded render finds the episode instead of starting a second load.
  if (suspense && episode !== undefined && !episode.settled) throw episode.promise;

  return state;
}
