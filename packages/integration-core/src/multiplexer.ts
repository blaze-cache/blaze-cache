/**
 * The per-cache subscription multiplexer.
 *
 * 0.5.0 ships no reactive API: there is only wildcard `on(listener)`, and **every**
 * wildcard listener switches on the Rust core's drop log. If each provider, each hook and
 * each devtools panel registered its own, a page would pay for N listeners and could never
 * return the drop log to its prior state until the last one detached.
 *
 * So integration-core owns exactly **one** refcounted listener per cache instance, held in
 * a `WeakMap` keyed by the cache — not by the provider, so two providers over the same
 * cache share it, and a cache nobody watches costs nothing at all. `subscribeValue`,
 * `subscribeTag`, `subscribeQuery` and `subscribeAsyncValue` are views over that single
 * listener.
 *
 * ## What each view guarantees
 *
 * * **Throttling.** Notifications coalesce: `throttleMs: 0` (the default) batches a
 *   synchronous burst into one microtask, a positive value batches into one trailing timer.
 *   N rapid mutations produce one recompute either way.
 * * **Stable snapshot identity.** A view only calls its listener when something a consumer
 *   could observe actually changed, and hands back the *previous* object when it did not.
 *   That is what makes `useSyncExternalStore` bail out instead of re-rendering forever.
 * * **Error isolation.** A listener that throws is reported through `onError` (or
 *   `console.error`) and every peer still runs — the mutation that woke them stands.
 * * **Exact teardown.** The last unsubscribe removes the wildcard listener, which restores
 *   the drop log to precisely the state it had before the first one attached.
 *
 * ## Tag fan-out
 *
 * Removal events cannot be attributed to a tag from their payload alone: `delete`/`evict`/
 * `expire`/`prune`/`clear` name keys only, and a keyless `remote-invalidate` names nothing.
 * The multiplexer therefore keeps a **per-watched-tag key mirror**, hydrated from
 * `keysWithTag()` when the first view for a tag appears and reconciled on every event — the
 * same technique core's own `CacheSubscriptions` uses. 0.5.0 added `tags` to `invalidate`,
 * so that one event no longer needs the mirror; everything else still does.
 *
 * A keyless `remote-invalidate`, a `remote-rotate`, or any event type added after this
 * build triggers a **broad revalidate**: every view wakes and re-reads rather than guessing
 * which keys moved.
 *
 * @packageDocumentation
 */

import type { BlazeCache, CacheEvent, QueryOptions, QueryResult } from '@blaze-cache/core';

import {
  errorState,
  pendingState,
  readAsyncState,
  readyState,
  reduceAsyncState,
  sameAsyncState,
} from './async.js';
import type { BlazeAsyncState } from './async.js';

/** How a view reports a failure without taking its peers down with it. */
export type ViewErrorSource = 'listener' | 'view';

/** Options every `subscribe*` view accepts. */
export interface SubscribeOptions {
  /**
   * Coalescing window in milliseconds.
   *
   * `0` (the default) batches everything that happens in the current tick into one
   * microtask — the right default for a UI, where a burst of writes should cause one
   * re-render. A positive value batches into one trailing timer instead, which is what you
   * want when a recompute is expensive and mutations arrive across ticks.
   */
  throttleMs?: number;
  /**
   * Called when the view's recompute or one of its listeners throws.
   *
   * Without it the failure goes to `console.error` — and, crucially, the remaining
   * listeners still run.
   */
  onError?: (error: unknown, source: ViewErrorSource) => void;
}

/** What a query view delivers: a page, or the setup error that prevented one. */
export type QueryViewState<V> =
  { status: 'ready'; result: QueryResult<V> } | { status: 'error'; error: unknown };

/** Listener for {@link subscribeValue}. Receives the cache's live reference, or `undefined`. */
export type ValueListener<V> = (value: V | undefined) => void;
/** Listener for {@link subscribeTag}. Receives the tag's current keys, membership-stable. */
export type TagListener = (keys: readonly string[]) => void;
/** Listener for {@link subscribeQuery}. */
export type QueryListener<V> = (state: QueryViewState<V>) => void;
/** Listener for {@link subscribeAsyncValue}. */
export type AsyncListener<V> = (state: BlazeAsyncState<V>) => void;

/** A snapshot of what the multiplexer currently holds for a cache. */
export interface MultiplexerStats {
  /** Active `subscribeValue`/`subscribeTag`/`subscribeQuery` views. */
  views: number;
  /** Keys with a live {@link subscribeAsyncValue} holder. */
  asyncKeys: number;
  /** Tags currently mirrored. */
  watchedTags: number;
  /** `true` while the single wildcard listener is registered on the cache. */
  attached: boolean;
}

/** Options for {@link subscribeAsyncValue}. */
export interface AsyncSubscribeOptions<V> extends SubscribeOptions {
  /**
   * Reads the value when it is not in memory — the tiered-mode path.
   *
   * Called only when the state is `pending` or `stale`, and its result is discarded if a
   * newer event already superseded it, so a slow load can never overwrite fresher data.
   * Defaults to no loader, which leaves the state `pending` until a write lands.
   *
   * In tiered mode pass `cache.getAsync.bind(cache)`; the synchronous fast path (a value
   * already in memory) still resolves without a round trip.
   */
  load?: (key: string) => V | undefined | Promise<V | undefined>;
}

// ------------------------------------------------------------------- views

interface BaseView {
  readonly kind: 'value' | 'tag' | 'query';
  active: boolean;
  dirty: boolean;
  scheduled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly throttleMs: number;
  readonly onError: ((error: unknown, source: ViewErrorSource) => void) | undefined;
}

interface ValueView<V> extends BaseView {
  readonly kind: 'value';
  readonly key: string;
  readonly listener: ValueListener<V>;
  last: V | undefined;
}

interface TagView extends BaseView {
  readonly kind: 'tag';
  readonly tag: string;
  readonly listener: TagListener;
  last: readonly string[] | undefined;
}

interface QueryView<V> extends BaseView {
  readonly kind: 'query';
  readonly filter: QueryOptions;
  readonly listener: QueryListener<V>;
  readonly mode: 'sync' | 'async';
  last: QueryViewState<V> | undefined;
  running: boolean;
  rerun: boolean;
}

type AnyView = ValueView<any> | TagView | QueryView<any>;

/** One key's shared async state, refcounted across every subscriber of that key. */
interface AsyncHolder<V> {
  readonly key: string;
  state: BlazeAsyncState<V>;
  /**
   * Listener functions and the number of live subscriptions each holds. A listener that
   * subscribes twice is **one** entry with count 2 — delivery stays deduplicated while
   * each subscription owns its own, independently stoppable handle. A plain `Set` would
   * merge the two into one entry, so the first stop would release the holder out from
   * under the second subscription.
   */
  readonly listeners: Map<AsyncListener<V>, number>;
  /** Bumped to discard an in-flight load that a newer event made obsolete. */
  token: number;
  loading: boolean;
  load: ((key: string) => V | undefined | Promise<V | undefined>) | undefined;
  onError: ((error: unknown, source: ViewErrorSource) => void) | undefined;
}

interface Multiplexer<V> {
  readonly cache: BlazeCache<V>;
  readonly views: Set<AnyView>;
  readonly asyncs: Map<string, AsyncHolder<V>>;
  readonly tagged: Map<string, Set<string>>;
  live: Set<string> | undefined;
  detach: (() => void) | undefined;
}

const MULTIPLEXERS = new WeakMap<object, Multiplexer<any>>();

function getMultiplexer<V>(cache: BlazeCache<V>): Multiplexer<V> {
  let mux = MULTIPLEXERS.get(cache) as Multiplexer<V> | undefined;
  if (mux === undefined) {
    mux = {
      cache,
      views: new Set(),
      asyncs: new Map(),
      tagged: new Map(),
      live: undefined,
      detach: undefined,
    };
    MULTIPLEXERS.set(cache, mux);
  }
  return mux;
}

// ------------------------------------------------------------- attach/detach

function attach<V>(mux: Multiplexer<V>): void {
  if (mux.detach !== undefined) return;
  mux.live = new Set(mux.cache.keys());
  for (const tag of mux.tagged.keys()) mux.tagged.set(tag, new Set(mux.cache.keysWithTag(tag)));
  mux.detach = mux.cache.on((event: CacheEvent<V>) => dispatch(mux, event));
}

function maybeDetach<V>(mux: Multiplexer<V>): void {
  if (mux.views.size > 0 || mux.asyncs.size > 0) return;
  mux.detach?.();
  mux.detach = undefined;
  mux.live = undefined;
  mux.tagged.clear();
}

// ------------------------------------------------------------------ dispatch

function dispatch<V>(mux: Multiplexer<V>, event: CacheEvent<V>): void {
  switch (event.type) {
    // Reads must never wake anybody — and the multiplexer is the one wildcard listener,
    // so this is also the hot path for every `get()` on the page.
    case 'hit':
    case 'miss':
      return;

    case 'set':
    case 'touch':
    case 'delete':
    case 'evict':
    case 'expire':
    case 'remote-set':
    case 'remote-delete':
      keyChange(mux, event.key, event.type, event);
      return;

    case 'invalidate':
    case 'prune':
      keysChange(mux, event.keys, event);
      return;

    case 'clear':
    case 'remote-clear':
      for (const view of [...mux.views]) markDirty(mux, view);
      for (const holder of [...mux.asyncs.values()]) asyncChange(mux, holder, event);
      if (mux.live !== undefined) mux.live.clear();
      for (const held of mux.tagged.values()) held.clear();
      return;

    // `remote-invalidate` and `remote-rotate` are keyless by design, and an event type
    // added after this build is equally unknowable: re-read rather than guess.
    default:
      for (const view of [...mux.views]) markDirty(mux, view);
      for (const holder of [...mux.asyncs.values()]) asyncChange(mux, holder, event);
      return;
  }
}

function keyChange<V>(
  mux: Multiplexer<V>,
  key: string,
  type: CacheEvent<V>['type'],
  event: CacheEvent<V>,
): void {
  const adding = type === 'set' || type === 'touch' || type === 'remote-set';

  const tags =
    mux.tagged.size > 0 ? (adding ? retag(mux, key) : untag(mux, key)) : ([] as string[]);

  if (mux.live !== undefined) {
    if (adding) mux.live.add(key);
    else mux.live.delete(key);
  }

  for (const view of [...mux.views]) {
    if (!view.active) continue;
    if (view.kind === 'value') {
      if (view.key === key) markDirty(mux, view);
    } else if (view.kind === 'tag') {
      if (tags.includes(view.tag)) markDirty(mux, view);
    } else {
      markDirty(mux, view);
    }
  }

  const holder = mux.asyncs.get(key);
  if (holder !== undefined) asyncChange(mux, holder, event);
}

function keysChange<V>(mux: Multiplexer<V>, keys: string[], event: CacheEvent<V>): void {
  const keySet = new Set(keys);
  const tagsToWake = new Set<string>();

  for (const key of keys) {
    mux.live?.delete(key);
    for (const [tag, held] of mux.tagged) {
      if (held.delete(key)) tagsToWake.add(tag);
    }
  }
  // 0.5.0's `invalidate` names the tags as well; the mirror may have lost a key (a remote
  // apply landed while nobody watched), so trust the payload where it speaks.
  if (event.type === 'invalidate') for (const tag of event.tags) tagsToWake.add(tag);

  for (const view of [...mux.views]) {
    if (!view.active) continue;
    if (view.kind === 'value') {
      if (keySet.has(view.key)) markDirty(mux, view);
    } else if (view.kind === 'tag') {
      if (tagsToWake.has(view.tag)) markDirty(mux, view);
    } else {
      markDirty(mux, view);
    }
  }

  for (const key of keys) {
    const holder = mux.asyncs.get(key);
    if (holder !== undefined) asyncChange(mux, holder, event);
  }
}

/** Re-reads `key`'s tags and settles every watched tag against them. */
function retag<V>(mux: Multiplexer<V>, key: string): string[] {
  const next = mux.cache.tagsOf(key);
  const hits: string[] = [];
  for (const [tag, held] of mux.tagged) {
    const wasIn = held.has(key);
    const isIn = next.includes(tag);
    if (isIn) held.add(key);
    else held.delete(key);
    if (wasIn || isIn) hits.push(tag);
  }
  return hits;
}

/** Drops `key` from every watched tag, returning the tags it just left. */
function untag<V>(mux: Multiplexer<V>, key: string): string[] {
  const hits: string[] = [];
  for (const [tag, held] of mux.tagged) if (held.delete(key)) hits.push(tag);
  return hits;
}

// ----------------------------------------------------------------- scheduling

function markDirty<V>(mux: Multiplexer<V>, view: AnyView): void {
  if (!view.active) return;
  view.dirty = true;
  if (view.scheduled) return;
  view.scheduled = true;

  if (view.throttleMs > 0) {
    view.timer = setTimeout(() => {
      view.timer = undefined;
      view.scheduled = false;
      flush(mux, view);
    }, view.throttleMs);
    return;
  }
  queueMicrotask(() => {
    view.scheduled = false;
    flush(mux, view);
  });
}

function flush<V>(mux: Multiplexer<V>, view: AnyView): void {
  if (!view.active || !view.dirty) return;
  view.dirty = false;
  try {
    switch (view.kind) {
      case 'value':
        flushValue(mux, view);
        break;
      case 'tag':
        flushTag(mux, view);
        break;
      case 'query':
        if (view.mode === 'async') void flushQueryAsync(mux, view);
        else flushQuery(mux, view);
        break;
    }
  } catch (error) {
    report(view, error, 'view');
  }
}

function flushValue<V>(mux: Multiplexer<V>, view: ValueView<V>): void {
  const value = mux.cache.peek(view.key);
  if (Object.is(view.last, value)) return; // stable identity: nothing observable moved
  view.last = value;
  call(view, () => view.listener(value));
}

function flushTag<V>(mux: Multiplexer<V>, view: TagView): void {
  const keys = mux.cache.keysWithTag(view.tag);
  if (view.last !== undefined && sameMembers(view.last, keys)) return;
  const snapshot = Object.freeze(keys);
  view.last = snapshot;
  call(view, () => view.listener(snapshot));
}

function flushQuery<V>(mux: Multiplexer<V>, view: QueryView<V>): void {
  let next: QueryViewState<V>;
  try {
    next = { status: 'ready', result: mux.cache.query(view.filter) };
  } catch (error) {
    next = { status: 'error', error };
  }
  publishQuery(view, next);
}

async function flushQueryAsync<V>(mux: Multiplexer<V>, view: QueryView<V>): Promise<void> {
  if (view.running) {
    view.rerun = true; // a mutation landed mid-flight: run once more, not twice concurrently
    return;
  }
  view.running = true;
  try {
    do {
      view.rerun = false;
      let next: QueryViewState<V>;
      try {
        next = { status: 'ready', result: await mux.cache.queryAsync(view.filter) };
      } catch (error) {
        next = { status: 'error', error };
      }
      if (!view.active) return;
      publishQuery(view, next);
    } while (view.rerun && view.active);
  } finally {
    view.running = false;
  }
}

function publishQuery<V>(view: QueryView<V>, next: QueryViewState<V>): void {
  if (view.last !== undefined && sameQueryState(view.last, next)) return;
  view.last = next;
  call(view, () => view.listener(next));
}

// ------------------------------------------------------------- deliver/report

/** Anything that can carry an `onError` — a view or an async holder. */
interface ErrorSink {
  onError?: (error: unknown, source: ViewErrorSource) => void;
}

function call(target: ErrorSink | undefined, run: () => void): void {
  try {
    run();
  } catch (error) {
    report(target, error, 'listener');
  }
}

function report(target: ErrorSink | undefined, error: unknown, source: ViewErrorSource): void {
  const handler = target?.onError;
  if (handler !== undefined) {
    try {
      handler(error, source);
    } catch {
      // An `onError` that throws must not take the event bus down with it.
    }
    return;
  }
  console.error(
    '[blaze-cache] integration-core: a subscriber failed — its peers still ran.',
    error,
  );
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const set = new Set(b);
  for (const key of a) if (!set.has(key)) return false;
  return true;
}

/** The `error` of an error state, or `undefined` — lets two states compare without a cast. */
function queryError<V>(state: QueryViewState<V>): unknown {
  return state.status === 'error' ? state.error : undefined;
}

function sameQueryState<V>(a: QueryViewState<V>, b: QueryViewState<V>): boolean {
  if (a.status !== b.status) return false;
  // The negation of this `||` narrows *both* sides to `ready`, which is the only way to
  // read `result` without a cast.
  if (a.status === 'error' || b.status === 'error') return Object.is(queryError(a), queryError(b));
  if (a.result === b.result) return true;
  if (a.result.nextCursor !== b.result.nextCursor) return false;
  if (a.result.total !== b.result.total) return false;
  if (a.result.truncated !== b.result.truncated) return false;
  if (a.result.items.length !== b.result.items.length) return false;
  for (let i = 0; i < a.result.items.length; i += 1) {
    if (!sameRow(a.result.items[i]!, b.result.items[i]!)) return false;
  }
  return true;
}

function sameRow<V>(
  a: QueryResult<V>['items'][number],
  b: QueryResult<V>['items'][number],
): boolean {
  if (a === b) return true;
  if (a.key !== b.key || a.ttlMs !== b.ttlMs || a.size !== b.size) return false;
  if (a.tags.length !== b.tags.length) return false;
  for (let i = 0; i < a.tags.length; i += 1) if (a.tags[i] !== b.tags[i]) return false;
  const av = (a as { value?: unknown }).value;
  const bv = (b as { value?: unknown }).value;
  if ('value' in a || 'value' in b) return Object.is(av, bv);
  return true;
}

// --------------------------------------------------------------- async state

function asyncChange<V>(mux: Multiplexer<V>, holder: AsyncHolder<V>, event: CacheEvent<V>): void {
  // Anything in flight is now obsolete: the event is newer than the load it would return.
  const token = ++holder.token;
  holder.loading = false;

  const next = reduceAsyncState(holder.state, event, () => mux.cache.peek(holder.key));
  if (next !== holder.state) {
    holder.state = next;
    notifyAsync(holder);
  }
  maybeLoad(holder, token);
}

function maybeLoad<V>(holder: AsyncHolder<V>, token: number): void {
  const load = holder.load;
  if (load === undefined || holder.loading) return;
  if (holder.state.status !== 'pending' && holder.state.stale !== true) return;

  holder.loading = true;
  let result: V | undefined | Promise<V | undefined>;
  try {
    result = load(holder.key);
  } catch (error) {
    settleAsync(holder, token, errorState<V>(error));
    return;
  }

  if (
    result !== null &&
    typeof result === 'object' &&
    typeof (result as Promise<V | undefined>).then === 'function'
  ) {
    void (result as Promise<V | undefined>).then(
      (value) =>
        settleAsync(holder, token, value === undefined ? pendingState<V>() : readyState(value)),
      (error: unknown) => settleAsync(holder, token, errorState<V>(error)),
    );
    return;
  }
  const value = result as V | undefined;
  settleAsync(holder, token, value === undefined ? pendingState<V>() : readyState(value));
}

function settleAsync<V>(holder: AsyncHolder<V>, token: number, next: BlazeAsyncState<V>): void {
  if (token !== holder.token) return; // superseded by a newer event or an unsubscribe
  holder.loading = false;
  if (sameAsyncState(holder.state, next)) return;
  holder.state = next;
  notifyAsync(holder);
}

function notifyAsync<V>(holder: AsyncHolder<V>): void {
  for (const listener of [...holder.listeners.keys()]) {
    if (!holder.listeners.has(listener)) continue;
    try {
      listener(holder.state);
    } catch (error) {
      report(holder, error, 'listener');
    }
  }
}

// ---------------------------------------------------------------- subscribe

/**
 * Watches one key and reports its value whenever it changes.
 *
 * The listener receives the cache's **live reference** — never a copy — or `undefined`
 * once the key is gone. It is not called on subscribe: read the current value first
 * (`cache.peek(key)`), then subscribe, exactly as `useSyncExternalStore` expects.
 *
 * @example
 * ```ts
 * const stop = subscribeValue(cache, 'react:user:42', (value) => render(value));
 * // ... later
 * stop(); // idempotent; the last stop removes the cache's wildcard listener
 * ```
 */
export function subscribeValue<V>(
  cache: BlazeCache<V>,
  key: string,
  listener: ValueListener<V>,
  options?: SubscribeOptions,
): () => void {
  const mux = getMultiplexer(cache);
  const view: ValueView<V> = {
    kind: 'value',
    key,
    listener,
    last: cache.peek(key),
    active: true,
    dirty: false,
    scheduled: false,
    timer: undefined,
    throttleMs: options?.throttleMs ?? 0,
    onError: options?.onError,
  };
  mux.views.add(view);
  attach(mux);
  return () => stopView(mux, view);
}

/**
 * Watches every key carrying `tag`, reporting the tag's **current key set**.
 *
 * The array is frozen and membership-stable: a listener that receives the same set twice
 * receives the *same array reference*, so a `useSyncExternalStore` snapshot comparison
 * bails out instead of re-rendering. The set is read from `keysWithTag()` at flush time —
 * the mirror is used only to decide *who* wakes, never to decide what is true.
 *
 * @example
 * ```ts
 * const stop = subscribeTag(cache, 'react:next:route', (keys) => render(keys));
 * ```
 */
export function subscribeTag(
  cache: BlazeCache<any>,
  tag: string,
  listener: TagListener,
  options?: SubscribeOptions,
): () => void {
  const mux = getMultiplexer(cache);
  if (!mux.tagged.has(tag)) mux.tagged.set(tag, new Set(cache.keysWithTag(tag)));

  const view: TagView = {
    kind: 'tag',
    tag,
    listener,
    last: undefined,
    active: true,
    dirty: false,
    scheduled: false,
    timer: undefined,
    throttleMs: options?.throttleMs ?? 0,
    onError: options?.onError,
  };
  mux.views.add(view);
  attach(mux);
  return () => {
    stopView(mux, view);
    // Last watcher of this tag out: stop paying for its key mirror.
    const stillWatched = [...mux.views].some((v) => v.kind === 'tag' && v.tag === tag);
    if (!stillWatched) mux.tagged.delete(tag);
  };
}

/**
 * Runs `filter` and reports a stable result page whenever a mutation could change it.
 *
 * The state is `{ status: 'ready', result }` or `{ status: 'error', error }` — a setup
 * failure such as `query() requires createCache({ indexes: true })` surfaces **as an
 * error state**, never as a silent empty page, so a binding can throw it at mount rather
 * than rendering "no results" for a misconfigured cache.
 *
 * The `result` object is reused verbatim when nothing observable changed (same rows, same
 * values by reference, same cursor), which is what keeps a query-driven render loop finite.
 *
 * Pass `mode: 'async'` to use `queryAsync()` — required in tiered mode, where the sync
 * `query()` would only see the in-memory working set.
 */
export function subscribeQuery<V>(
  cache: BlazeCache<V>,
  filter: QueryOptions,
  listener: QueryListener<V>,
  options?: SubscribeOptions & { mode?: 'sync' | 'async' },
): () => void {
  const mux = getMultiplexer(cache);
  const mode = options?.mode ?? 'sync';
  if (mode === 'async' && typeof cache.queryAsync !== 'function') {
    throw new TypeError(
      "[blaze-cache] subscribeQuery(..., { mode: 'async' }) needs a cache with queryAsync().",
    );
  }
  const view: QueryView<V> = {
    kind: 'query',
    filter,
    listener,
    mode,
    last: undefined,
    running: false,
    rerun: false,
    active: true,
    dirty: false,
    scheduled: false,
    timer: undefined,
    throttleMs: options?.throttleMs ?? 0,
    onError: options?.onError,
  };
  mux.views.add(view);
  attach(mux);
  return () => stopView(mux, view);
}

/**
 * Watches one key as a {@link BlazeAsyncState} — the shared pending/ready/error machine
 * with the eviction rule built in.
 *
 * State is **shared per (cache, key)**: two components watching the same key get one
 * holder, one loader and one in-flight request, and the last unsubscribe releases it.
 * A new subscriber is notified immediately with the holder's current state, so a late
 * mount converges without waiting for the next mutation.
 *
 * @example
 * ```ts
 * const stop = subscribeAsyncValue(cache, key, setState, {
 *   load: (k) => cache.getAsync(k), // tiered mode: disk is the source of truth
 * });
 * ```
 */
export function subscribeAsyncValue<V>(
  cache: BlazeCache<V>,
  key: string,
  listener: AsyncListener<V>,
  options?: AsyncSubscribeOptions<V>,
): () => void {
  const mux = getMultiplexer(cache);

  const existing = mux.asyncs.get(key);
  const holder: AsyncHolder<V> = (existing as AsyncHolder<V> | undefined) ?? {
    key,
    state: readAsyncState(cache, key),
    listeners: new Map(),
    token: 0,
    loading: false,
    load: undefined,
    onError: undefined,
  };
  if (existing === undefined) mux.asyncs.set(key, holder);

  if (options?.load !== undefined) holder.load = options.load;
  if (options?.onError !== undefined) holder.onError = options.onError;

  attach(mux);
  holder.listeners.set(listener, (holder.listeners.get(listener) ?? 0) + 1);

  // Converge the late subscriber immediately: its own first read may predate an in-flight
  // load, and without this it would sit on `pending` until the next mutation.
  call(holder, () => listener(holder.state));
  maybeLoad(holder, holder.token);

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const count = holder.listeners.get(listener) ?? 0;
    if (count > 1) {
      // One of this listener's subscriptions is gone; another still holds the entry.
      holder.listeners.set(listener, count - 1);
      return;
    }
    holder.listeners.delete(listener);
    if (holder.listeners.size > 0) return;
    holder.token += 1; // discard any load still in flight
    // Release by identity, never by key alone: this handle must only ever take down the
    // holder it was created for. Deleting whatever now sits at `key` — and detaching the
    // wildcard listener with it — would orphan a fresh subscriber of the same key.
    if (mux.asyncs.get(key) !== holder) return;
    mux.asyncs.delete(key);
    maybeDetach(mux);
  };
}

function stopView<V>(mux: Multiplexer<V>, view: AnyView): void {
  if (!view.active) return;
  view.active = false;
  view.dirty = false;
  view.scheduled = false;
  if (view.timer !== undefined) {
    clearTimeout(view.timer);
    view.timer = undefined;
  }
  mux.views.delete(view);
  maybeDetach(mux);
}

// ------------------------------------------------------------------ read/query

/**
 * The current page for `filter`, computed once — the `getSnapshot` half of
 * `useSyncExternalStore`. Returns a **fresh** object, so hold it (`useState(() => …)`)
 * rather than calling it per render.
 *
 * A thrown `query()` (indexes off, malformed options) becomes `{ status: 'error' }`
 * instead of propagating, so the first render shows the setup problem rather than crashing
 * the tree before the subscription exists.
 */
export function readQueryState<V>(cache: BlazeCache<V>, filter: QueryOptions): QueryViewState<V> {
  try {
    return { status: 'ready', result: cache.query(filter) };
  } catch (error) {
    return { status: 'error', error };
  }
}

const WHERE_IDS = new WeakMap<object, number>();
let whereSequence = 0;

/**
 * A stable, deterministic key for a query filter — the dependency a reactive query hook
 * needs so it resubscribes when the filter *changes* and not when the caller rebuilds an
 * equivalent object each render.
 *
 * `where` is a function and cannot be serialized, so it is identified by reference through
 * an internal id table: memoize an inline `where` if you do not want it to force a
 * resubscribe.
 */
export function queryFilterKey(filter: QueryOptions): string {
  let where: number | null = null;
  if (filter.where !== undefined) {
    where = WHERE_IDS.get(filter.where as object) ?? null;
    if (where === null) {
      whereSequence += 1;
      where = whereSequence;
      WHERE_IDS.set(filter.where as object, where);
    }
  }
  return JSON.stringify([
    filter.prefix ?? null,
    filter.tags?.any ?? null,
    filter.tags?.all ?? null,
    filter.tags?.none ?? null,
    filter.ttlRange?.min ?? null,
    filter.ttlRange?.max ?? null,
    filter.keys ?? null,
    filter.limit,
    filter.cursor ?? null,
    filter.includeValues ?? false,
    filter.maxEntries ?? null,
    filter.maxValueBytes ?? null,
    filter.fullScan ?? false,
    filter.withTotal ?? false,
    where,
  ]);
}

/**
 * What the multiplexer currently holds for `cache` — the observability the conformance
 * suite asserts "zero listeners after unmount" and "two mounts share one listener" against.
 *
 * Returns all-zeros for a cache that has never been subscribed to, which is itself the
 * answer the teardown case wants.
 */
export function multiplexerStats<V>(cache: BlazeCache<V>): MultiplexerStats {
  const mux = MULTIPLEXERS.get(cache);
  if (mux === undefined) return { views: 0, asyncKeys: 0, watchedTags: 0, attached: false };
  return {
    views: mux.views.size,
    asyncKeys: mux.asyncs.size,
    watchedTags: mux.tagged.size,
    attached: mux.detach !== undefined,
  };
}

/**
 * Delivers `event` to a cache's multiplexer as if the cache had raised it.
 *
 * The cache cannot be told to re-emit its own events, but a binding's response to `evict`
 * versus `invalidate` has to be testable. This is that lever — for tests and devtools
 * only; production events always arrive from the real bus.
 */
export function emitCacheEvent<V>(cache: BlazeCache<V>, event: CacheEvent<V>): void {
  const mux = MULTIPLEXERS.get(cache);
  if (mux === undefined) return;
  dispatch(mux, event);
}

// -------------------------------------------------------------------- probing

/** A live view of a cache's `on()` registrations. */
export interface CacheListenerProbe {
  /** Registrations still live — every `on()` whose unsubscribe has not run. */
  count(): number;
  /** Total `on()` calls observed since the probe was installed, live or not. */
  registrations(): number;
  /** Removes the probe, leaving the cache exactly as it was. */
  restore(): void;
}

/**
 * Counts a cache's live listener registrations by wrapping `on()`.
 *
 * The core exposes no public listener count, yet "N mounts share one wildcard listener"
 * and "the drop log goes back to its prior state" are both statements about registrations.
 * Wrapping is the only way to observe them from outside — and it is why the probe wraps the
 * **returned unsubscribe** too: a listener that is added and removed must not leak into the
 * count.
 *
 * Install it **before** the behaviour you want to observe; registrations made before the
 * probe are invisible to it, which is why the assertions are written as deltas
 * (`count() - liveBefore`) rather than absolutes.
 *
 * @example
 * ```ts
 * const probe = instrumentCache(cache);
 * const before = probe.count();
 * const stop = subscribeValue(cache, key, listener);
 * probe.count() - before; // 1 — one shared listener, however many mounts follow
 * stop();
 * probe.restore();
 * ```
 */
export function instrumentCache(cache: BlazeCache<any>): CacheListenerProbe {
  const original = cache.on.bind(cache) as (...args: unknown[]) => () => void;
  let live = 0;
  let registrations = 0;

  cache.on = ((...args: unknown[]) => {
    const unsubscribe = original(...args);
    live += 1;
    registrations += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        live -= 1;
      }
      unsubscribe();
    };
  }) as BlazeCache<any>['on'];

  return {
    count: () => live,
    registrations: () => registrations,
    restore: () => {
      Reflect.deleteProperty(cache, 'on');
    },
  };
}
