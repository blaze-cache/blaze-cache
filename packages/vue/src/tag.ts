/**
 * The tag composable: the live key list under one tag, for tag-driven recomputation.
 *
 * @packageDocumentation
 */

import { shallowRef, type ShallowRef } from 'vue';
import { subscribeTag, type ViewErrorSource } from '@blaze-cache/integration-core';

import { disposeOnScopeEnd, useBlazeContext } from './plugin.js';

/** Options for {@link useBlazeTag}. */
export interface UseBlazeTagOptions {
  /**
   * Coalescing window for membership changes — `0` (default) batches a synchronous burst
   * into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /** Reported when this subscription's delivery throws; falls back to the plugin. */
  onError?: (error: unknown) => void;
}

/**
 * The keys currently carrying `tag`, as a `shallowRef` that tracks membership.
 *
 * This is the recomputation trigger for anything keyed by a tag rather than a value:
 * `watch(keys, recompute)` re-runs exactly when the tag's membership changes (writes to
 * an unchanged key set do not fire — the multiplexer hands out a membership-stable
 * array). For a single value's reactivity use {@link useBlazeValue} instead.
 *
 * @example
 * ```ts
 * const keys = useBlazeTag('vue:session');
 * watch(keys, () => session.refresh()); // revalidateTag-shaped invalidation
 * ```
 */
export function useBlazeTag(
  tag: string,
  options?: UseBlazeTagOptions,
): ShallowRef<readonly string[]> {
  const { cache, onError } = useBlazeContext();
  const keys = shallowRef<readonly string[]>(cache.keysWithTag(tag));

  const stop = subscribeTag(
    cache,
    tag,
    (next) => {
      keys.value = next;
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

  return keys;
}
