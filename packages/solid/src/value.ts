/**
 * The value accessor: `createBlazeValue(key)` — a Solid signal over the shared
 * subscription multiplexer.
 *
 * @packageDocumentation
 */

import { createSignal, onCleanup, type Accessor } from 'solid-js';
import { subscribeValue, type ViewErrorSource } from '@blaze-cache/integration-core';
import { readThrough } from '@blaze-cache/integration-core/snapshot';

import { useBlaze } from './context.js';
import { assertClient } from './guard.js';

/** Options for {@link createBlazeValue}. */
export interface CreateBlazeValueOptions {
  /**
   * Coalescing window for change notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /**
   * Reported when this subscription's delivery throws. Falls back to the provider's
   * `onError`, then to `console.error` — a failing accessor never takes its peers down.
   */
  onError?: (error: unknown) => void;
}

/**
 * The cache's **live reference** at `key` as an `Accessor`, updating when (and only
 * when) it changes.
 *
 * Built on `subscribeValue` from the shared multiplexer: a page with fifty of these holds
 * exactly one wildcard listener on the cache, and disposing the last owner removes it.
 * The accessor hands back the same object the cache holds — never cloned, never proxied —
 * and Solid's signal compares by reference, so an unrelated write to another key leaves
 * it untouched and an unchanged delivery costs no re-render. The trade-off is Solid's: a
 * signal notifies on reference change only, so **mutating the cached object in place does
 * not wake anything** — replace the value (or write through the cache) instead.
 *
 * The subscription lives exactly as long as the owner that created it: `onCleanup` stops
 * it when the component unmounts or the `createRoot` is disposed, so teardown needs no
 * code to remember — the zero-listeners contract, for free. On a **tiered** cache this
 * reads memory only: a value that lives solely on disk reads as `undefined` (use
 * {@link createBlazeAsyncValue} for that path).
 *
 * The first read goes through the restored snapshot overlay, so a record staged beside
 * the cache is visible on the very first pass.
 *
 * @example
 * ```ts
 * const user = createBlazeValue<User>(resolveKey(['solid', 'user', id]));
 * user(); // the cache's own object; replace it to notify, don't mutate it
 * ```
 *
 * @throws during a server render, and when no `<BlazeProvider>` is above the call.
 */
export function createBlazeValue<V = any>(
  key: string,
  options?: CreateBlazeValueOptions,
): Accessor<V | undefined> {
  assertClient('createBlazeValue');
  const { cache, onError } = useBlaze<V>();

  // `setValue(() => next)`: Solid's setter treats a function argument as an updater, so
  // wrapping keeps a *value* that happens to be a function from being called with the
  // previous one.
  const [value, setValue] = createSignal<V | undefined>(readThrough<V>(cache, key));

  const stop = subscribeValue<V>(cache, key, (next) => setValue(() => next), {
    throttleMs: options?.throttleMs,
    onError: (error: unknown, source: ViewErrorSource) => {
      if (options?.onError !== undefined) options.onError(error);
      else onError(error, source);
    },
  });
  onCleanup(() => stop());

  return value;
}
