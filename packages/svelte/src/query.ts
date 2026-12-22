/**
 * The query store: `blazeQueryStore(filter)` — a `readable` page that re-runs itself
 * through the **shared** subscription multiplexer whenever a mutation could change its
 * result, with `nextCursor`/`loadMore`/`refresh` for paging.
 *
 * @packageDocumentation
 */

import { readable, type Readable } from 'svelte/store';
import {
  readQueryState,
  subscribeQuery,
  type QueryViewState,
  type ViewErrorSource,
} from '@blaze-cache/integration-core';
import type { QueryOptions, QueryResult } from '@blaze-cache/core';

import { getBlazeContext } from './context.js';

/**
 * core's exact setup failure, matched by message: indexes off is a *configuration*
 * mistake, so the store rethrows it during the component's initialisation (the stack
 * names the option) instead of surfacing an error state that looks like "no results".
 */
const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

/** Interned so a re-seed back to `pending` keeps the same reference. */
const PENDING = Object.freeze({ status: 'pending' }) as { readonly status: 'pending' };

/** Shared empty page — one frozen array every `pending`/`error` value hands out. */
const EMPTY_ITEMS = Object.freeze([]) as unknown as QueryResult<never>['items'];

/** The store's state machine: the multiplexer's two variants, plus tiered `pending`. */
type QueryState<V> = QueryViewState<V> | typeof PENDING;

/** `true` when the read failed for the one reason that must throw instead of render. */
function isSetupFailure(state: QueryState<unknown>): state is { status: 'error'; error: Error } {
  return (
    state.status === 'error' && state.error instanceof Error && state.error.message === SETUP_ERROR
  );
}

/** Options for {@link blazeQueryStore}. */
export interface BlazeQueryStoreOptions {
  /**
   * Use `queryAsync()` instead of the sync `query()` — the right choice in tiered mode,
   * where `query()` would only see the in-memory working set (core warns about exactly
   * that). The first page arrives as `pending` until the fetch settles.
   *
   * Tiered mode has no synchronous read to fail on, so an `indexes: false` setup
   * mistake surfaces as the async view's `'error'` state rather than a throw — the sync
   * path (default) throws during initialisation either way.
   */
  tiered?: boolean;
  /**
   * Coalescing window for mutation notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /** Reported when this subscription's delivery throws; falls back to the context's `onError`. */
  onError?: (error: unknown) => void;
}

/** What {@link blazeQueryStore} returns: the current page plus its two controls. */
export interface BlazeQueryState<V> {
  /**
   * `'pending'` only in tiered mode before the first `queryAsync()` settles (and after a
   * `refresh()` that has no page to keep on screen); `'error'` when the query failed —
   * a *setup* failure on the sync path throws instead of landing here.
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
 * The filter is fixed at creation — `loadMore()`/`refresh()` move the cursor *inside*
 * that filter (a fresh filter object is never substituted for yours), and the
 * subscription is compared by content, so re-subscribing after a cursor move only
 * happens when the page actually changes. For a filter driven by reactive state,
 * re-create the store when it moves (a `{#key}` block remounts cleanly) — stores are
 * created during initialisation, where Svelte's context lives.
 *
 * Reactive queries need `createCache({ indexes: true })` — with indexes off the store
 * **throws** core's setup error during initialisation rather than silently scanning.
 *
 * @example
 * ```svelte
 * <script>
 *   import { blazeQueryStore } from '@blaze-cache/svelte';
 *   const page = blazeQueryStore<Row>({ prefix: 'todos:', limit: 20 });
 * </script>
 *
 * {#each $page.items as row}<Row {row} />{/each}
 * {#if $page.nextCursor}<button on:click={$page.loadMore}>More</button>{/if}
 * ```
 */
export function blazeQueryStore<V = any>(
  filter: QueryOptions,
  options?: BlazeQueryStoreOptions,
): Readable<BlazeQueryState<V>> {
  const { cache, onError } = getBlazeContext<V>();
  const tiered = options?.tiered ?? false;
  const throttleMs = options?.throttleMs;
  const localOnError = options?.onError;

  // `undefined` = follow whatever cursor the filter itself carries; `null` = explicit
  // page one (what `refresh()` asks for); a string = a page `loadMore()` chose.
  let cursor: string | null | undefined = undefined;
  let nonce = 0;
  /** Set by the active subscription, cleared on teardown — how the controls re-run it. */
  let resubscribe: (() => void) | null = null;
  /** The last published state — what `loadMore()`'s guard reads. */
  let lastState: QueryState<V>;

  const effectiveFilter = (): QueryOptions =>
    cursor === undefined ? filter : { ...filter, cursor: cursor ?? undefined };

  const loadMore = (): void => {
    if (lastState.status !== 'ready' || lastState.result.nextCursor === null) return;
    cursor = lastState.result.nextCursor;
    resubscribe?.();
  };

  const refresh = (): void => {
    cursor = null; // explicit page one — overrides even a cursor the filter carried
    nonce += 1;
    resubscribe?.();
  };

  const makeState = (state: QueryState<V>): BlazeQueryState<V> => ({
    status: state.status,
    items: state.status === 'ready' ? state.result.items : EMPTY_ITEMS,
    nextCursor: state.status === 'ready' ? state.result.nextCursor : null,
    total: state.status === 'ready' ? state.result.total : undefined,
    truncated: state.status === 'ready' ? state.result.truncated : undefined,
    error: state.status === 'error' ? state.error : undefined,
    loadMore,
    refresh,
  });

  // Sync path: seed (and validate) synchronously so an indexes-off configuration throws
  // during initialisation. The tiered path has no synchronous read to fail on — calling
  // `query()` here would both warn ("memory-only in tiered mode") and defeat the point
  // of `tiered: true`, so its setup failures arrive as `'error'` through the async view.
  const seeded: QueryState<V> = tiered ? PENDING : readQueryState<V>(cache, filter);
  if (!tiered && isSetupFailure(seeded)) throw seeded.error;
  lastState = seeded;

  return readable(makeState(seeded), (set) => {
    /** Bumped by every listener delivery and every re-run — what obsoletes an in-flight fetch. */
    let token = 0;
    let stop: (() => void) | null = null;

    const run = (): void => {
      stop?.();
      stop = null;
      const active = effectiveFilter();
      const fetchToken = ++token;

      const publish = (next: QueryState<V>): void => {
        lastState = next;
        set(makeState(next));
      };

      stop = subscribeQuery<V>(
        cache,
        active,
        (next) => {
          token += 1; // the view answered: any in-flight first fetch is now obsolete
          publish(next);
        },
        {
          mode: tiered ? 'async' : 'sync',
          throttleMs,
          onError: (error: unknown, source: ViewErrorSource) => {
            if (localOnError !== undefined) localOnError(error);
            else onError(error, source);
          },
        },
      );

      if (tiered) {
        // A fresh async view never runs until an event lands, so the first page is ours
        // to fetch — token-guarded so a mutation that beats it, a cursor move, or an
        // unsubscribe always wins.
        void cache.queryAsync<V>(active).then(
          (result) => {
            if (token === fetchToken) publish({ status: 'ready', result });
          },
          (error: unknown) => {
            if (token === fetchToken) publish({ status: 'error', error });
          },
        );
      } else {
        // Read once more now that the subscription exists: a mutation between the
        // initialisation-time seed and this moment would otherwise stay invisible until
        // the *next* event.
        publish(readQueryState<V>(cache, active));
      }
    };

    resubscribe = run;
    run();

    return () => {
      resubscribe = null;
      token += 1; // an in-flight first fetch must not publish into a dead subscription
      stop?.();
      stop = null;
    };
  });
}
