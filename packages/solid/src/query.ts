/**
 * The reactive query accessor: a filter that re-runs itself through the **shared**
 * subscription multiplexer whenever a mutation could change its result.
 *
 * @packageDocumentation
 */

import { createComputed, createSignal, onCleanup, type Accessor } from 'solid-js';
import {
  queryFilterKey,
  readQueryState,
  subscribeQuery,
  type QueryViewState,
  type ViewErrorSource,
} from '@blaze-cache/integration-core';
import type { QueryOptions, QueryResult } from '@blaze-cache/core';

import { useBlaze } from './context.js';
import { assertClient } from './guard.js';

/**
 * core's exact setup failure, matched by message: indexes off is a *configuration*
 * mistake, so the accessor rethrows it during setup (the stack names the option)
 * instead of surfacing an error state that looks like "no results".
 */
const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

/** Shared empty page — one frozen array every non-ready view hands out. */
const EMPTY_ITEMS = Object.freeze([]) as unknown as QueryResult<never>['items'];

/** The accessor's state machine: the multiplexer's two variants, plus tiered `pending`. */
type QueryState<V> = QueryViewState<V> | { readonly status: 'pending' };

/** The signal's seed — replaced by the first read before anyone can observe it. */
const PENDING = Object.freeze({ status: 'pending' }) as { readonly status: 'pending' };

/** `true` when the read failed for the one reason that must throw instead of render. */
function isSetupFailure(state: QueryState<unknown>): state is { status: 'error'; error: Error } {
  return (
    state.status === 'error' && state.error instanceof Error && state.error.message === SETUP_ERROR
  );
}

/** Options for {@link createBlazeQuery}. */
export interface CreateBlazeQueryOptions {
  /**
   * Use `queryAsync()` instead of the sync `query()` — the right choice in tiered mode,
   * where `query()` would only see the in-memory working set (core warns about exactly
   * that). The first page arrives as `pending` until the fetch settles.
   */
  tiered?: boolean;
  /**
   * Coalescing window for mutation notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /** Reported when this subscription's delivery throws; falls back to the provider. */
  onError?: (error: unknown) => void;
}

/** What {@link createBlazeQuery} returns: the current page plus its two controls. */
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
   * Advance to the page after `nextCursor` — `items` then shows *that* page (cursors
   * page; they do not accumulate). A no-op on the last page or before the first result.
   */
  loadMore(): void;
  /**
   * Restart from page one: resets the cursor (even one the filter itself carried) and
   * re-runs. In tiered mode the current page stays visible until the fresh one lands.
   */
  refresh(): void;
}

/**
 * The page for `filter`, live: every mutation that could change it re-runs it through
 * the one multiplexer the cache shares with every other subscriber.
 *
 * `filter` may be a plain object or an **accessor** — pass `() => ({ prefix: q() })`
 * when the filter depends on reactive state, and the subscription follows it (the
 * filter's *content* is the subscription identity, so a fresh but equivalent object
 * never resubscribes). `cursor` is owned by the accessor: `loadMore()` follows
 * `nextCursor`, `refresh()` restarts at page one, and neither mutates your object.
 *
 * Reactive queries need `createCache({ indexes: true })` — with indexes off the
 * accessor **throws** core's setup error during setup rather than silently scanning.
 *
 * @example
 * ```ts
 * const page = createBlazeQuery<Row>(() => ({ prefix: `todos:${q()}:`, limit: 20 }));
 * page().items; // the current page, by reference
 * page().loadMore();
 * ```
 *
 * @throws during a server render, when no `<BlazeProvider>` is above the call, and on a
 *   configuration error (indexes off) — never as an error *state*.
 */
export function createBlazeQuery<V = any>(
  filter: QueryOptions | (() => QueryOptions),
  options?: CreateBlazeQueryOptions,
): Accessor<BlazeQueryState<V>> {
  assertClient('createBlazeQuery');
  const { cache, onError } = useBlaze<V>();
  const tiered = options?.tiered ?? false;
  const throttleMs = options?.throttleMs;

  // `undefined` = follow whatever cursor the filter itself carries; `null` = explicit page
  // one (what `refresh()` asks for); a string = a page `loadMore()` chose.
  const [cursor, setCursor] = createSignal<string | null | undefined>(undefined);
  const [nonce, setNonce] = createSignal(0);

  const effectiveFilter = (): QueryOptions => {
    const base = typeof filter === 'function' ? filter() : filter;
    const at = cursor();
    return at === undefined ? base : { ...base, cursor: at ?? undefined };
  };

  const loadMore = (): void => {
    const current = state();
    if (current.status !== 'ready' || current.nextCursor === null) return;
    setCursor(current.nextCursor);
  };

  const refresh = (): void => {
    setCursor(null); // explicit page one — overrides even a cursor the filter carried
    setNonce((value) => value + 1);
  };

  const makeView = (view: QueryState<V>): BlazeQueryState<V> => ({
    status: view.status,
    items: view.status === 'ready' ? view.result.items : EMPTY_ITEMS,
    nextCursor: view.status === 'ready' ? view.result.nextCursor : null,
    total: view.status === 'ready' ? view.result.total : undefined,
    truncated: view.status === 'ready' ? view.result.truncated : undefined,
    error: view.status === 'error' ? view.error : undefined,
    loadMore,
    refresh,
  });

  // Seeded so the accessor is correct even if the computed below has not run yet (it is
  // eager in Solid 1.x, but the contract must not rest on that). Nothing can observe
  // this value: the read below and the first computed run happen in the same
  // synchronous block, before this function returns.
  const first: QueryState<V> = tiered ? PENDING : readQueryState<V>(cache, effectiveFilter());
  if (isSetupFailure(first)) throw first.error;
  const [state, setState] = createSignal<BlazeQueryState<V>>(makeView(first));

  // Content-based subscription identity: the effective filter's serial form plus the
  // refresh nonce — never the filter's object identity, so an equivalent inline object
  // does not resubscribe while a change of *content* does.
  let subscribed = '';
  let stop: (() => void) | null = null;
  let fetch = 0;

  const run = (): void => {
    // Every read the next subscription depends on happens here, before the identity
    // check, so the computed re-runs when any of them moves — even when the content is
    // unchanged and the check below then keeps the existing subscription.
    const active = effectiveFilter();
    const stamp = nonce();
    const key = `${queryFilterKey(active)}#${stamp}`;
    if (key === subscribed) return;
    subscribed = key;

    stop?.();
    stop = null;

    const next: QueryState<V> = tiered ? PENDING : readQueryState<V>(cache, active);
    if (isSetupFailure(next)) throw next.error;
    setState(makeView(next));

    stop = subscribeQuery<V>(cache, active, (view) => setState(makeView(view)), {
      mode: tiered ? 'async' : 'sync',
      throttleMs,
      onError: (error: unknown, source: ViewErrorSource) => {
        if (options?.onError !== undefined) options.onError(error);
        else onError(error, source);
      },
    });

    if (tiered) {
      // A fresh async view never runs until an event lands, so the first page is ours to
      // fetch — token-guarded so a filter move that supersedes it (or a disposal) wins.
      const mine = ++fetch;
      void cache.queryAsync(active).then(
        (result) => {
          if (fetch === mine) setState(makeView({ status: 'ready', result }));
        },
        (error) => {
          if (fetch === mine) setState(makeView({ status: 'error', error }));
        },
      );
    }
  };

  createComputed(run);
  onCleanup(() => {
    fetch += 1; // discard a first-page fetch still in flight
    stop?.();
    stop = null;
  });

  return state;
}
