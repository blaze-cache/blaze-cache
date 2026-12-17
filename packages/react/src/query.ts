/**
 * The reactive query hook: a filter that re-runs itself through the **shared**
 * subscription multiplexer whenever a mutation could change its result.
 *
 * @packageDocumentation
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  queryFilterKey,
  readQueryState,
  subscribeQuery,
  type QueryViewState,
  type ViewErrorSource,
} from '@blaze-cache/integration-core';
import type { QueryOptions, QueryResult } from '@blaze-cache/core';

import { useBlazeCache } from './context.js';

/**
 * core's exact setup failure, matched by message: indexes off is a *configuration*
 * mistake, so the hook rethrows it during render (an error boundary names the option)
 * instead of rendering an error state that looks like "no results".
 */
const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

/** Interned so a re-seed back to `pending` keeps the same reference. */
const PENDING = Object.freeze({ status: 'pending' }) as { status: 'pending' };

/** Shared empty page — one frozen array every `pending`/`error` render hands out. */
const EMPTY_ITEMS = Object.freeze([]) as unknown as QueryResult<never>['items'];

/** The hook's state machine: the multiplexer's two variants, plus tiered `pending`. */
type QueryState<V> = QueryViewState<V> | { readonly status: 'pending' };

/** What the effect captured — `subKey` lets a stale delivery identify itself and bail. */
interface QuerySlot<V> {
  subKey: string;
  state: QueryState<V>;
}

/** Options for {@link useBlazeQueryState}. */
export interface UseBlazeQueryStateOptions {
  /**
   * Use `queryAsync()` instead of the sync `query()` — the right choice in tiered mode,
   * where `query()` would only see the in-memory working set (core warns about exactly
   * that). The first page arrives as `pending` until the fetch settles.
   */
  tiered?: boolean;
  /**
   * Coalescing window for mutation notifications — `0` (default) batches a synchronous
   * burst into one re-render, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /** Reported when this subscription's delivery throws; falls back to the provider. */
  onError?: (error: unknown) => void;
}

/** What {@link useBlazeQueryState} returns: the current page plus its two controls. */
export interface BlazeQueryState<V> {
  /**
   * `'pending'` only in tiered mode before the first `queryAsync()` settles (and after a
   * filter move that has no page to keep on screen); `'error'` when the query failed —
   * a *setup* failure throws instead of landing here.
   */
  status: 'pending' | 'ready' | 'error';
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
   * Advance to the page after `nextCursor` — `items` then shows *that* page (cursors page;
   * they do not accumulate). A no-op on the last page or before the first result.
   */
  loadMore(): void;
  /**
   * Restart from page one: resets the cursor (even one the filter itself carried) and
   * re-runs. In tiered mode the current page stays visible until the fresh one lands.
   */
  refresh(): void;
}

/**
 * The page for `filter`, live: every mutation that could change it re-runs it through the
 * one multiplexer the cache shares with every other subscriber.
 *
 * The filter is compared by **content** (`queryFilterKey`), so passing a fresh inline
 * `{ prefix: 'todos' }` every render does not resubscribe; changing what it *says* does.
 * `cursor` is deliberately owned by the hook: `loadMore()` follows `nextCursor` and
 * `refresh()` restarts at page one, without ever mutating the object you passed.
 *
 * Reactive queries need `createCache({ indexes: true })` — with indexes off the hook
 * **throws** core's setup error during the first render rather than silently scanning.
 *
 * @example
 * ```tsx
 * const { status, items, nextCursor, loadMore, refresh } = useBlazeQueryState<Row>({
 *   prefix: 'todos:',
 *   limit: 20,
 * });
 * ```
 */
export function useBlazeQueryState<V = any>(
  filter: QueryOptions,
  options?: UseBlazeQueryStateOptions,
): BlazeQueryState<V> {
  const { cache, onError } = useBlazeCache<V>();
  const tiered = options?.tiered ?? false;
  const throttleMs = options?.throttleMs;

  // The caller's handler, read at delivery time: an inline arrow must not re-subscribe
  // (and, in tiered mode, re-fetch the page) on every render.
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

  // `undefined` = follow whatever cursor the filter itself carries; `null` = explicit page
  // one (what `refresh()` asks for); a string = a page `loadMore()` chose.
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [nonce, setNonce] = useState(0);

  const effectiveFilter = useMemo<QueryOptions>(
    () => (cursor === undefined ? filter : { ...filter, cursor: cursor ?? undefined }),
    [filter, cursor],
  );
  // Content-based subscription identity: the effective filter's serial form plus the
  // refresh nonce. Never the filter's object identity.
  const subKey = `${queryFilterKey(effectiveFilter)}#${nonce}`;

  const [slot, setSlot] = useState<QuerySlot<V>>(() => ({
    subKey,
    state: tiered ? PENDING : readQueryState<V>(cache, effectiveFilter),
  }));

  // Render-phase re-seed: when the filter's content moves (loadMore, refresh, a new filter
  // from the parent), sync mode re-reads *before* committing — no stale frame — while
  // tiered mode keeps a settled page on screen until its replacement arrives. React
  // re-renders immediately; nothing observable happens in between. The fresh state is
  // assigned locally too, so the rest of *this* pass (the setup-error throw below) judges
  // the state the re-seed produced, not the one it replaced.
  let state = slot.state;
  if (slot.subKey !== subKey) {
    const previous = state;
    state = tiered
      ? previous.status === 'ready'
        ? previous
        : PENDING
      : readQueryState<V>(cache, effectiveFilter);
    setSlot({ subKey, state });
  }

  useEffect(() => {
    let cancelled = false;
    let token = 0;

    const publish = (state: QueryState<V>): void => {
      // A delivery from a superseded subscription (filter moved between render and this
      // effect's cleanup) must not overwrite the re-seeded state.
      if (cancelled) return;
      setSlot((previous) => (previous.subKey === subKey ? { subKey, state } : previous));
    };

    const stop = subscribeQuery<V>(
      cache,
      effectiveFilter,
      (next) => {
        token += 1; // the view answered: any in-flight first fetch is now obsolete
        publish(next);
      },
      { mode: tiered ? 'async' : 'sync', throttleMs, onError: handleError },
    );

    if (tiered) {
      // A fresh async view never runs until an event lands, so the first page is ours to
      // fetch — token-guarded so a mutation that beats it, or an unmount, always wins.
      const myToken = ++token;
      void cache.queryAsync(effectiveFilter).then(
        (result) => {
          if (token === myToken) publish({ status: 'ready', result });
        },
        (error) => {
          if (token === myToken) publish({ status: 'error', error });
        },
      );
    } else {
      // Read once more now that the subscription exists: a mutation between this render's
      // read and this effect would otherwise stay invisible until the *next* event.
      publish(readQueryState<V>(cache, effectiveFilter));
    }

    return () => {
      cancelled = true;
      token += 1;
      stop();
    };
    // `handleError` is stable (the provider's dispatcher never changes identity) and
    // `effectiveFilter`'s content *is* `subKey` — an equivalent inline filter object is
    // intentionally not a dependency, so the subscription (and tiered fetch) only
    // rebuilds when the filter, mode or throttle actually moves.
  }, [cache, subKey, tiered, throttleMs, handleError]);

  const loadMore = useCallback(() => {
    const current = state;
    if (current.status !== 'ready') return;
    const next = current.result.nextCursor;
    if (next === null) return;
    setCursor(next);
  }, [state]);

  const refresh = useCallback(() => {
    setCursor(null); // explicit page one — overrides even a cursor the filter carried
    setNonce((value) => value + 1);
  }, []);

  const view = useMemo<BlazeQueryState<V>>(
    () => ({
      status: state.status,
      items: state.status === 'ready' ? state.result.items : EMPTY_ITEMS,
      nextCursor: state.status === 'ready' ? state.result.nextCursor : null,
      total: state.status === 'ready' ? state.result.total : undefined,
      truncated: state.status === 'ready' ? state.result.truncated : undefined,
      error: state.status === 'error' ? state.error : undefined,
      loadMore,
      refresh,
    }),
    [state, loadMore, refresh],
  );

  // After every hook, so an erroring render and a healthy one run the same hook list.
  if (
    state.status === 'error' &&
    state.error instanceof Error &&
    state.error.message === SETUP_ERROR
  ) {
    throw state.error;
  }

  return view;
}
