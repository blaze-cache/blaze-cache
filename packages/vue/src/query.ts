/**
 * The reactive query composable: a filter that re-runs itself through the **shared**
 * subscription multiplexer whenever a mutation could change its result.
 *
 * @packageDocumentation
 */

import { computed, shallowRef, watch, type ShallowRef } from 'vue';
import {
  queryFilterKey,
  readQueryState,
  subscribeQuery,
  type QueryViewState,
  type ViewErrorSource,
} from '@blaze-cache/integration-core';
import type { QueryOptions, QueryResult } from '@blaze-cache/core';

import { disposeOnScopeEnd, useBlazeContext } from './plugin.js';

/**
 * core's exact setup failure, matched by message: indexes off is a *configuration*
 * mistake, so the composable rethrows it during setup (the stack names the option)
 * instead of surfacing an error state that looks like "no results".
 */
const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

/** Shared empty page — one frozen array every `error` view hands out. */
const EMPTY_ITEMS = Object.freeze([]) as unknown as QueryResult<never>['items'];

/** `true` when the read failed for the one reason that must throw instead of render. */
function isSetupFailure(
  state: QueryViewState<unknown>,
): state is { status: 'error'; error: Error } {
  return (
    state.status === 'error' && state.error instanceof Error && state.error.message === SETUP_ERROR
  );
}

/** Options for {@link useBlazeQuery}. */
export interface UseBlazeQueryOptions {
  /**
   * Coalescing window for mutation notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /** Reported when this subscription's delivery throws; falls back to the plugin. */
  onError?: (error: unknown) => void;
}

/** What {@link useBlazeQuery} returns: the current page plus its two controls. */
export interface BlazeQueryState<V> {
  /** `'error'` when the query failed — a *setup* failure throws instead of landing here. */
  status: 'ready' | 'error';
  /** The page at the current cursor — `[]` until one arrives. By reference, never copied. */
  items: QueryResult<V>['items'];
  /** Last key of this page when more matches follow; pass-through for your own paging UI. */
  nextCursor: string | null;
  /** Present only when the filter asked for `withTotal`. */
  total?: number;
  /** `true` when `maxEntries`/`maxValueBytes` cut this page short. */
  truncated?: boolean;
  /** Present on `'error'`. */
  error?: unknown;
  /**
   * Advance to the page after `nextCursor` — `items` then shows *that* page (cursors
   * page; they do not accumulate). A no-op on the last page or before the first result.
   */
  loadMore(): void;
  /**
   * Restart from page one: resets the cursor (even one the filter itself carried) and
   * re-runs.
   */
  refresh(): void;
}

/**
 * The page for `filter`, live: every mutation that could change it re-runs it through
 * the one multiplexer the cache shares with every other subscriber.
 *
 * `filter` may be a plain object or a **getter** — pass `() => ({ prefix: q.value })`
 * when the filter depends on reactive state, and the subscription follows it (the
 * filter's *content* is the subscription identity, so a fresh but equivalent object
 * never resubscribes). `cursor` is owned by the composable: `loadMore()` follows
 * `nextCursor`, `refresh()` restarts at page one, and neither mutates your object.
 *
 * Reactive queries need `createCache({ indexes: true })` — with indexes off the
 * composable **throws** core's setup error during setup rather than silently scanning.
 *
 * @example
 * ```ts
 * const page = useBlazeQuery<Row>(() => ({ prefix: `todos:${q.value}:`, limit: 20 }));
 * page.value.items; // the current page, by reference
 * page.value.loadMore();
 * ```
 */
export function useBlazeQuery<V = any>(
  filter: QueryOptions | (() => QueryOptions),
  options?: UseBlazeQueryOptions,
): ShallowRef<BlazeQueryState<V>> {
  const { cache, onError } = useBlazeContext<V>();

  // `undefined` = follow whatever cursor the filter itself carries; `null` = explicit
  // page one (what `refresh()` asks for); a string = a page `loadMore()` chose.
  const cursor = shallowRef<string | null | undefined>(undefined);
  const nonce = shallowRef(0);
  const reactiveFilter = typeof filter === 'function' ? computed(filter) : null;

  const effectiveFilter = computed<QueryOptions>(() => {
    const base = reactiveFilter === null ? (filter as QueryOptions) : reactiveFilter.value;
    return cursor.value === undefined ? base : { ...base, cursor: cursor.value ?? undefined };
  });
  // Content-based subscription identity: the effective filter's serial form plus the
  // refresh nonce — never the filter's object identity.
  const subKey = computed(() => `${queryFilterKey(effectiveFilter.value)}#${nonce.value}`);

  const loadMore = (): void => {
    const current = view.value;
    if (current.status !== 'ready' || current.nextCursor === null) return;
    cursor.value = current.nextCursor;
  };

  const refresh = (): void => {
    cursor.value = null; // explicit page one — overrides even a cursor the filter carried
    nonce.value += 1;
  };

  const makeView = (state: QueryViewState<V>): BlazeQueryState<V> => ({
    status: state.status === 'ready' ? 'ready' : 'error',
    items: state.status === 'ready' ? state.result.items : EMPTY_ITEMS,
    nextCursor: state.status === 'ready' ? state.result.nextCursor : null,
    total: state.status === 'ready' ? state.result.total : undefined,
    truncated: state.status === 'ready' ? state.result.truncated : undefined,
    error: state.status === 'error' ? state.error : undefined,
    loadMore,
    refresh,
  });

  const initial = readQueryState<V>(cache, effectiveFilter.value);
  if (isSetupFailure(initial)) throw initial.error;
  const view = shallowRef<BlazeQueryState<V>>(makeView(initial));

  let stop: (() => void) | null = null;
  watch(
    subKey,
    () => {
      stop?.();
      const active = effectiveFilter.value;
      const state = readQueryState<V>(cache, active);
      // The filter moved onto a cache that cannot answer it — same fail-fast as setup.
      if (isSetupFailure(state)) throw state.error;
      view.value = makeView(state);
      stop = subscribeQuery<V>(
        cache,
        active,
        (next) => {
          view.value = makeView(next);
        },
        {
          throttleMs: options?.throttleMs,
          onError: (error: unknown, source: ViewErrorSource) => {
            if (options?.onError !== undefined) options.onError(error);
            else onError(error, source);
          },
        },
      );
    },
    // `sync`: `loadMore()`/`refresh()` are user actions, and the fresh page must be on
    // screen before the next render — no scheduled gap in between.
    { immediate: true, flush: 'sync' },
  );
  disposeOnScopeEnd(() => stop?.());

  return view;
}
