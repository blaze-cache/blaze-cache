/**
 * The async/tiered value accessor: the shared pending/ready/error machine as a Solid
 * signal — the read path for a cache whose values may live only on disk.
 *
 * @packageDocumentation
 */

import { createSignal, onCleanup, type Accessor } from 'solid-js';
import {
  readAsyncState,
  sameAsyncState,
  subscribeAsyncValue,
  type BlazeAsyncState,
  type ViewErrorSource,
} from '@blaze-cache/integration-core';

import { useBlaze } from './context.js';
import { assertClient } from './guard.js';

/** Options for {@link createBlazeAsyncValue}. */
export interface CreateBlazeAsyncValueOptions<V> {
  /**
   * Reads the value when it is not in memory — the tiered-mode path. Defaults to
   * `cache.getAsync`. Called only while the state is `pending` or `stale`, and its result
   * is discarded if a newer event already superseded it.
   *
   * The default matters: the multiplexer's own loader option defaults to *no* loader,
   * which leaves a `pending` state `pending` until a write lands. Handing the holder
   * `cache.getAsync` makes a disk-only value converge on its own, exactly like React's
   * `useBlazeAsyncValue`.
   */
  load?: (key: string) => V | undefined | Promise<V | undefined>;
  /** Reported when this subscription's delivery throws; falls back to the provider. */
  onError?: (error: unknown) => void;
}

/**
 * The value at `key` as a {@link BlazeAsyncState} — for tiered mode, where
 * {@link createBlazeValue} only ever reads memory (a value that lives solely on disk
 * reads as `undefined` there).
 *
 * State is shared per (cache, key): two accessors watching the same key hold one holder,
 * one loader and one in-flight request, and disposing the last owner releases it. A late
 * subscriber converges immediately with the holder's current state instead of waiting for
 * the next mutation.
 *
 * The eviction rule is built in: a value the cache dropped to stay in capacity keeps its
 * `value` and sets `stale: true` (show it, refresh in the background), while an
 * invalidation drops to `pending`. Render `stale` state — it is still renderable.
 *
 * There is no `suspense` option: Solid's `<Suspense>` pairs with `createResource`, and
 * this accessor is a plain signal over the shared machine, so read `state()` and branch
 * on `status` instead.
 *
 * The subscription lives exactly as long as the owner that created it — `onCleanup` stops
 * it when the component unmounts or the `createRoot` is disposed.
 *
 * @example
 * ```ts
 * const user = createBlazeAsyncValue<User>(resolveKey(['solid', 'user', id]));
 * createEffect(() => {
 *   const state = user();
 *   if (state.status === 'ready') show(state.value, state.stale === true);
 * });
 * ```
 *
 * @throws during a server render, and when no `<BlazeProvider>` is above the call.
 */
export function createBlazeAsyncValue<V = any>(
  key: string,
  options?: CreateBlazeAsyncValueOptions<V>,
): Accessor<BlazeAsyncState<V>> {
  assertClient('createBlazeAsyncValue');
  const { cache, onError } = useBlaze<V>();

  const [state, setState] = createSignal<BlazeAsyncState<V>>(readAsyncState<V>(cache, key));

  const stop = subscribeAsyncValue<V>(
    cache,
    key,
    (next) => {
      // Event deliveries reach here already deduped (the holder drops a same-content
      // state before notifying), but the converge-on-subscribe delivery carries a *fresh
      // object* for the state this accessor just read. Replacing the signal's value with
      // it would change the reference without changing anything observable — and Solid
      // notifies on reference change — so keep the value whenever the content is equal.
      setState((previous) => (sameAsyncState(previous, next) ? previous : next));
    },
    {
      load: options?.load ?? ((target: string) => cache.getAsync(target)),
      onError: (error: unknown, source: ViewErrorSource) => {
        if (options?.onError !== undefined) options.onError(error);
        else onError(error, source);
      },
    },
  );
  onCleanup(() => stop());

  return state;
}
