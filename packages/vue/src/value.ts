/**
 * The value composable: `useBlazeValue` (reactive) and `trigger` (the escape hatch for
 * in-place mutation).
 *
 * Reads go **through the snapshot overlay** (`readThrough`), so a server-rendered record
 * staged by `restoreSnapshot()` is visible on the very first client pass and the value a
 * component sees never flickers between "restored" and "live".
 *
 * @packageDocumentation
 */

import { shallowRef, triggerRef, type ShallowRef } from 'vue';
import { subscribeValue, type ViewErrorSource } from '@blaze-cache/integration-core';
import { readThrough } from '@blaze-cache/integration-core/snapshot';

import { disposeOnScopeEnd, useBlazeContext } from './plugin.js';

/** Options for {@link useBlazeValue}. */
export interface UseBlazeValueOptions {
  /**
   * Coalescing window for change notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /**
   * Reported when this subscription's delivery throws. Falls back to the plugin's
   * `onError`, then to `console.error` — a failing composable never takes its peers down.
   */
  onError?: (error: unknown) => void;
}

/**
 * The live value at `key` as a **`shallowRef`**, updating when (and only when) it changes.
 *
 * Built on `subscribeValue` from the shared multiplexer: a page with fifty of these holds
 * exactly one wildcard listener on the cache, and the last scope to dispose removes it.
 *
 * The ref holds the cache's **live reference** — never cloned, never deep-proxied — so
 * identity is preserved end to end. The trade-off is Vue's: a `shallowRef` notifies on
 * reference change only, so **mutating the cached object in place does not trigger an
 * update** — replace `ref.value` with a new object, or call {@link trigger} as the
 * explicit escape hatch.
 *
 * On a **tiered** cache this reads memory only: a value that lives solely on disk reads
 * as `undefined`.
 *
 * @example
 * ```ts
 * const user = useBlazeValue<User>(resolveKey(['vue', 'user', id]));
 * // user.value is the cache's own object; replace it to notify, don't mutate it.
 * ```
 */
export function useBlazeValue<V = any>(
  key: string,
  options?: UseBlazeValueOptions,
): ShallowRef<V | undefined> {
  const { cache, onError } = useBlazeContext<V>();
  const value = shallowRef<V | undefined>(readThrough<V>(cache, key));

  const stop = subscribeValue<V>(
    cache,
    key,
    (next) => {
      value.value = next;
    },
    {
      throttleMs: options?.throttleMs,
      onError: (error: unknown, source: ViewErrorSource) => {
        if (options?.onError !== undefined) options.onError(error);
        else onError(error, source);
      },
    },
  );
  disposeOnScopeEnd(stop);

  return value;
}

/**
 * The escape hatch for in-place mutation: a `shallowRef` notifies only when its `.value`
 * reference changes, so `todo.done = true` on the cached object is invisible to Vue.
 *
 * Replace the value instead (`value.value = { ...value.value, done: true }`) whenever you
 * can — that is the by-reference contract working as designed. When you deliberately
 * mutated in place, `trigger(value)` forces exactly one notification.
 *
 * @example
 * ```ts
 * const todos = useBlazeValue<Todo[]>(key);
 * todos.value?.push(next); // in place — nothing re-renders
 * trigger(todos); // …until you say so
 * ```
 */
export function trigger<V>(ref: ShallowRef<V>): void {
  triggerRef(ref);
}
