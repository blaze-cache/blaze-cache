/**
 * The one async state shape every binding maps onto its own primitive — React's
 * `use()`/Suspense, Vue's async composables, Svelte's awaited stores, Solid's resources.
 *
 * The shape and its transitions live here so the semantics **cannot drift per framework**:
 * a value evicted by the cache is treated one way and a value invalidated by the
 * application is treated another, and that distinction is the same in every binding.
 *
 * ## Eviction vs invalidation
 *
 * | Event | Meaning | Transition |
 * | --- | --- | --- |
 * | `evict` | the cache dropped it to stay in capacity — **disk still has it** | keep `value`, set `stale: true` |
 * | `invalidate`, `delete`, `remote-delete`, `expire`, `prune`, `clear`, `remote-clear` | the data is **gone** | drop to `{ status: 'pending' }` |
 * | `set`, `touch`, `remote-set` | a fresh value landed | `ready` with the re-read value |
 * | `remote-invalidate`, `remote-rotate`, unknown | broad revalidate — *anything* may have moved | keep `value`, set `stale: true` |
 * | `hit`, `miss` | reads | never reach here |
 *
 * A `stale: true` state is still renderable: the binding shows what it has and re-fetches
 * in the background. A `pending` state has nothing to show.
 *
 * @packageDocumentation
 */

import type { CacheEvent, BlazeCache } from '@blaze-cache/core';
import { stagedRecord } from './overlay.js';

/**
 * The shared async state.
 *
 * Deliberately not a discriminated union: bindings hand this straight to their own async
 * primitive, and optional `value`/`error`/`stale` fields survive that mapping without the
 * consumer having to re-narrow on every framework's terms.
 */
export interface BlazeAsyncState<V> {
  status: 'pending' | 'ready' | 'error';
  /** Present on `ready`. The cache's **live reference** — never a copy. */
  value?: V;
  /** Present on `error`. */
  error?: unknown;
  /**
   * `true` when the value may no longer be accurate: it was evicted (so disk still has it)
   * or a broad revalidate was signalled. Show it, then refresh.
   */
  stale?: boolean;
}

/**
 * The shared "nothing to show yet" state.
 *
 * Frozen and interned: `pendingState() === pendingState()`, so a component that re-reads it
 * every render still gets a stable reference.
 */
const PENDING: BlazeAsyncState<never> = Object.freeze({ status: 'pending' });

/** `{ status: 'pending' }` — the interned shared instance. */
export function pendingState<V>(): BlazeAsyncState<V> {
  return PENDING as BlazeAsyncState<V>;
}

/** `{ status: 'ready', value }`, with `stale` present only when it is `true`. */
export function readyState<V>(value: V, stale = false): BlazeAsyncState<V> {
  return stale ? { status: 'ready', value, stale: true } : { status: 'ready', value };
}

/** `{ status: 'error', error }`. */
export function errorState<V>(error: unknown): BlazeAsyncState<V> {
  return { status: 'error', error };
}

/**
 * Duck-typed guard for {@link BlazeAsyncState}.
 *
 * Checks the discriminator only — `value` may legitimately be anything, including
 * `undefined`, so inspecting it would reject valid states.
 */
export function isBlazeAsyncState(value: unknown): value is BlazeAsyncState<unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const status = (value as { status?: unknown }).status;
  return status === 'pending' || status === 'ready' || status === 'error';
}

/**
 * Reference equality of the *observable* fields — what React's `Object.is` snapshot check
 * needs. Two states are the same when nothing a consumer could read has changed.
 */
export function sameAsyncState<V>(a: BlazeAsyncState<V>, b: BlazeAsyncState<V>): boolean {
  return (
    a.status === b.status &&
    Object.is(a.value, b.value) &&
    Object.is(a.error, b.error) &&
    a.stale === b.stale
  );
}

/**
 * The state a cache holds for `key` **right now**, without subscribing.
 *
 * Side-effect free: it uses `has`/`peek`, so it cannot move the hit rate or decide who gets
 * evicted next. Returns a fresh object for `ready`, so hold the reference — a
 * `useState(() => readAsyncState(cache, key))` initializer, not a call per render.
 *
 * A restored snapshot record counts as `ready` here for the same reason `readThrough`
 * serves it: the app *can* read that value, so the async hook must not report `pending` for
 * a key every other read path shows. Staged records are only ever visible while the live
 * cache does not hold the key, so the two can never disagree.
 *
 * `pending` returns the interned shared instance and is therefore always safe to re-read.
 */
export function readAsyncState<V>(cache: BlazeCache<V>, key: string): BlazeAsyncState<V> {
  if (cache.has(key)) return readyState(cache.peek(key) as V);
  const staged = stagedRecord(cache, key);
  if (staged !== undefined) return readyState(staged.value as V);
  return pendingState();
}

/**
 * Applies one cache event to an async state, returning the next state.
 *
 * Returns the **same object** when nothing observable changed, so a listener that re-renders
 * on every event still bails out when the event was a no-op.
 *
 * The caller must only pass events that concern the watched key — that is exactly what the
 * multiplexer's value views guarantee. `prune` and `invalidate` carry a key list, and this
 * reducer reads them as "my entry went" because the multiplexer only wakes a view whose own
 * key was named.
 *
 * @param state - the current state.
 * @param event - one cache event.
 * @param read - optional re-read used by the write events (`set`/`touch`/`remote-set`) so
 *   the transition lands on the *fresh* value instead of the one just replaced. Without it
 *   a write marks the held value `stale: true` rather than inventing a value it does not
 *   have.
 * @example
 * ```ts
 * const next = reduceAsyncState(state, event, () => cache.peek(key));
 * if (next !== state) setState(next); // no re-render when the event changed nothing
 * ```
 */
export function reduceAsyncState<V>(
  state: BlazeAsyncState<V>,
  event: CacheEvent<V>,
  read?: () => V | undefined,
): BlazeAsyncState<V> {
  const next = compute(state, event, read);
  return sameAsyncState(state, next) ? state : next;
}

function compute<V>(
  state: BlazeAsyncState<V>,
  event: CacheEvent<V>,
  read: (() => V | undefined) | undefined,
): BlazeAsyncState<V> {
  switch (event.type) {
    // The cache reclaimed the entry itself — disk still holds it, so keep rendering the
    // last known value and flag it for a background `getAsync()` refresh.
    case 'evict':
      return state.status === 'ready' ? { ...state, stale: true } : state;

    // The data is gone: nothing to show, and nothing to keep stale either.
    case 'invalidate':
    case 'delete':
    case 'remote-delete':
    case 'expire':
    case 'prune':
    case 'clear':
    case 'remote-clear':
      return pendingState();

    // A fresh value landed. With a reader we land on it; without one the value we hold may
    // now be the *previous* one, which is precisely what `stale` means.
    case 'set':
    case 'touch':
    case 'remote-set': {
      if (read !== undefined) {
        const value = read();
        return value === undefined ? pendingState() : readyState(value);
      }
      return state.status === 'ready' ? { ...state, stale: true } : state;
    }

    // Keyless by design: a remote tab invalidated something, or the generation rotated.
    // Re-read rather than assume a specific key disappeared.
    case 'remote-invalidate':
    case 'remote-rotate':
      return state.status === 'ready' ? { ...state, stale: true } : state;

    // Reads never reach here (the multiplexer drops them); an event type added after this
    // build is treated as "something may have changed" rather than ignored.
    case 'hit':
    case 'miss':
      return state;
    default:
      return state.status === 'ready' ? { ...state, stale: true } : state;
  }
}
