'use client';

/**
 * The snapshot window: the cache-shaped object a server render and the first client pass
 * read and write **before** the real wasm cache exists.
 *
 * A `<BlazeCacheProvider>` constructs one per instance from the server's
 * `initialSnapshot`. From the app's point of view it *is* a {@link BlazeCache} — the
 * hooks, the subscription multiplexer and the imperative verbs all drive it unchanged —
 * but every read falls through to the staged snapshot records and every write is
 * **queued** instead of hitting wasm. When the effect builds the real cache, the provider
 * hands the window's records over (`toSnapshot`) and replays the queue (`replay`), then
 * swaps the context in a single commit.
 *
 * ## Guarantees
 *
 * * **No wasm, no IndexedDB, no module singleton.** Every field lives on the instance;
 *   two windows (two requests, two tabs, two tests) share nothing but the read-only
 *   overlay `WeakMap` keyed by themselves.
 * * **Identical reads across the swap.** `has()` is deliberately always `false` so the
 *   restored-only readers (`readRestored`, which `getServerSnapshot` uses) and the
 *   through-readers (`readThrough`) both land on the same staged record — the value the
 *   server rendered with.
 * * **Ordered replay.** Writes made before the cache exists apply to it in call order,
 *   after the snapshot restore, so an app write always beats the rendered snapshot and a
 *   later `delete`/`invalidateTags`/`clear` cannot be undone by records the restore
 *   staged (the replay gap-fills the overlay explicitly, because the cache only
 *   announces removals of keys it held itself).
 *
 * @packageDocumentation
 */

import type {
  BlazeCache,
  CacheEvent,
  EntrySummary,
  QueryOptions,
  QueryResult,
  QueryValueRow,
  SetOptions,
} from '@blaze-cache/core';
import {
  SNAPSHOT_VERSION,
  clearRestored,
  evictRestored,
  evictRestoredByTags,
  hasRestored,
  readThrough,
  restoredKeys,
  restoredRecord,
  restoreSnapshot,
  stageRestored,
  type Snapshot,
  type SnapshotRecord,
} from '@blaze-cache/integration-core/snapshot';

/** One write made before the real cache existed, kept in call order for {@link SnapshotWindow.replay}. */
type QueuedOp<V> =
  | {
      readonly type: 'set';
      readonly key: string;
      readonly value: V;
      readonly options?: SetOptions;
    }
  | { readonly type: 'delete'; readonly key: string }
  | { readonly type: 'invalidate'; readonly tags: readonly string[] }
  | { readonly type: 'clear' };

/** A wildcard listener on the window — the same shape the cache's own `on()` takes. */
type WindowListener<V> = (event: CacheEvent<V>) => void;

/**
 * The one cast this package needs: `BlazeCache` is a **class**, so the facade is nominal
 * and never structurally assignable to it. The provider performs the same cast once, at
 * the context boundary; nothing else in the runtime pretends.
 */
function asCache<V>(window: SnapshotWindow<V>): BlazeCache<V> {
  return window as unknown as BlazeCache<V>;
}

export class SnapshotWindow<V = any> {
  readonly #listeners = new Set<WindowListener<V>>();
  #queue: QueuedOp<V>[] = [];
  #replayed = false;
  #settled = false;

  readonly #flush: Promise<void>;
  #resolveFlush!: () => void;
  #rejectFlush!: (reason: unknown) => void;

  /**
   * Stages `initialSnapshot` beside this window — the records the server rendered with.
   *
   * `undefined` (a page that opted out of the bridge) leaves the window empty; anything
   * malformed or version-skewed degrades to "no snapshot" exactly as `restoreSnapshot`
   * documents, never a throw during render.
   */
  constructor(initialSnapshot?: unknown) {
    this.#flush = new Promise<void>((resolve, reject) => {
      this.#resolveFlush = resolve;
      this.#rejectFlush = reject;
    });
    // The failure is reported through the provider's `onError`; this guard keeps an
    // un-awaited `flush()` from becoming an unhandled rejection while every caller that
    // *does* await it still sees the rejection.
    void this.#flush.catch(() => {});

    if (initialSnapshot !== undefined && initialSnapshot !== null) {
      restoreSnapshot(asCache(this), initialSnapshot);
    }
  }

  // ------------------------------------------------------------------ reads

  /**
   * Always `false` — the live cache does not exist yet, and the restored-only readers
   * (`readRestored`, i.e. React's `getServerSnapshot`) must fall through to the overlay
   * rather than short-circuit. This is what keeps the server's HTML and the client's
   * first pass on the same record.
   */
  has(_key: string): boolean {
    return false;
  }

  /** The value the app renders: the staged record, `undefined` when there is none. */
  peek(key: string): V | undefined {
    return readThrough<V>(asCache(this), key);
  }

  /**
   * Every **readable** staged key, lexicographically sorted — the wasm core's
   * `BTreeMap` order, and expired records excluded exactly as core's `keys()` excludes
   * them (they are not entries any reader can reach).
   */
  keys(): string[] {
    return this.#sortedKeys().filter((key) => restoredRecord(this, key) !== undefined);
  }

  /** The readable staged keys carrying `tag`, sorted. */
  keysWithTag(tag: string): string[] {
    return this.#sortedKeys().filter(
      (key) => restoredRecord(this, key)?.tags.includes(tag) === true,
    );
  }

  /** The tags staged for `key`, or none. */
  tagsOf(key: string): string[] {
    return restoredRecord(this, key)?.tags ?? [];
  }

  /** The staged value as a promise — the tiered read path before the cache exists. */
  async getAsync(key: string): Promise<V | undefined> {
    return this.peek(key);
  }

  // ----------------------------------------------------------------- writes

  /**
   * Stages the record so reads see it immediately, then queues the write for the real
   * cache. Emits `set` so every mounted hook re-reads — the window is a cache to them.
   */
  set(key: string, value: V, options?: SetOptions): void {
    stageRestored(this, {
      key,
      value,
      tags: options?.tags === undefined ? [] : [...options.tags],
      ttlMs: snapshotTtl(options?.ttlMs),
      storedAt: Date.now(),
      ...(options?.sizeHint === undefined ? {} : { size: options.sizeHint }),
    });
    this.#queue.push({
      type: 'set',
      key,
      value,
      ...(options === undefined ? {} : { options }),
    });
    this.#emit({ type: 'set', key });
  }

  /**
   * Drops the staged record and queues the removal.
   *
   * The queue entry is pushed **unconditionally**: the real cache may hold the key from
   * IndexedDB even though the window never saw it, so a `delete` the window answers
   * `false` to must still reach the cache. `false` therefore means "nothing staged here",
   * exactly like core's answer for a key it never held.
   */
  delete(key: string): boolean {
    const had = hasRestored(this, key);
    evictRestored(this, [key]);
    this.#queue.push({ type: 'delete', key });
    if (had) this.#emit({ type: 'delete', key });
    return had;
  }

  /**
   * Evicts every staged record carrying one of `tags` and queues the purge.
   *
   * Queued even when nothing was staged — core always queues the disk-side tag purge —
   * but emitted only when a record actually went, so no hook wakes for a no-op.
   */
  invalidateTags(...tags: string[]): string[] {
    const wanted = new Set(tags);
    const removed = this.#sortedKeys().filter(
      (key) => restoredRecord(this, key)?.tags.some((tag) => wanted.has(tag)) === true,
    );
    evictRestoredByTags(this, tags);
    this.#queue.push({ type: 'invalidate', tags: [...tags] });
    if (removed.length > 0) this.#emit({ type: 'invalidate', keys: removed, tags: [...tags] });
    return removed;
  }

  /** Forgets every staged record and queues the clear. */
  clear(): void {
    const had = restoredKeys(this).length > 0;
    clearRestored(this);
    this.#queue.push({ type: 'clear' });
    if (had) this.#emit({ type: 'clear' });
  }

  // -------------------------------------------------------------- lifecycle

  /**
   * Resolves once {@link replay} has applied the queued writes to the real cache —
   * `await flush()` after a burst of pre-swap writes. Rejects only when creation or the
   * replay itself failed (reported through `onError` as well).
   */
  flush(): Promise<void> {
    return this.#flush;
  }

  /**
   * Settles the flush promise. The provider calls this **only** when cache creation (or
   * the replay) failed: success is settled by {@link replay} itself. Idempotent — the
   * first settlement wins.
   */
  settle(error?: unknown): void {
    if (this.#settled) return;
    this.#settled = true;
    if (error === undefined) this.#resolveFlush();
    else this.#rejectFlush(error);
  }

  /**
   * Applies every queued write to `real`, **in call order**, then settles the flush
   * promise. Called exactly once by the provider, after `restoreSnapshot(real,
   * toSnapshot())`.
   *
   * Removals gap-fill the real cache's overlay explicitly: `delete`/`invalidateTags`
   * announce only what the cache itself held, but the restore may have staged the very
   * record the app is now removing — without the gap-fill the swap would resurrect it.
   * An app `set` lands *after* the restore, so a write made during the first pass always
   * beats the snapshot the server rendered.
   */
  replay(real: BlazeCache<V>): void {
    if (this.#replayed) return;
    this.#replayed = true;
    try {
      for (const op of this.#queue) {
        switch (op.type) {
          case 'set':
            real.set(op.key, op.value, op.options);
            break;
          case 'delete':
            real.delete(op.key);
            evictRestored(real, [op.key]);
            break;
          case 'invalidate':
            real.invalidateTags(...op.tags);
            evictRestoredByTags(real, op.tags);
            break;
          case 'clear':
            real.clear();
            clearRestored(real);
            break;
        }
      }
      this.#queue = [];
    } catch (error) {
      this.settle(error);
      throw error;
    }
    this.settle();
  }

  /**
   * The window's readable records as a snapshot — what the provider stages into the real
   * cache before replaying. Expired and redacted records are left out: they are not
   * readable here, so they must not become readable on the other side of the swap.
   */
  toSnapshot(): Snapshot {
    const records: SnapshotRecord[] = [];
    for (const key of this.#sortedKeys()) {
      const record = restoredRecord(this, key);
      if (record !== undefined) records.push({ ...record });
    }
    return { version: SNAPSHOT_VERSION, capturedAt: Date.now(), records };
  }

  // ---------------------------------------------------------------- events

  /**
   * A wildcard subscription on the window — the surface the multiplexer and the overlay's
   * removal listener attach to. Unsubscribing mid-dispatch stops a listener from seeing
   * the in-flight event, mirroring the cache's own bus.
   */
  on(listener: WindowListener<V>): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: CacheEvent<V>): void {
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        // The write already happened — a bad subscriber must not abort its siblings or
        // surface out of a successful `set`.
        console.error(
          '[blaze-cache] event listener failed — the remaining listeners still run.',
          error,
        );
      }
    }
  }

  // ---------------------------------------------------------------- query

  /**
   * The staged records as a bounded, sorted-key page — the window has no indexes, so
   * every constraint is applied here with core's own predicates and error messages.
   *
   * One deliberate divergence: core refuses `query()` without `indexes: true` (or an
   * explicit `fullScan`), while the window **always scans** — it is small, finite and
   * pre-swap. A filter that only works because of that would fail after the swap with
   * core's setup error, which is exactly when an app should hear about it.
   */
  query<V2 = V>(filter: QueryOptions): QueryResult<V2> {
    assertWindowQueryOptions(filter);

    const now = Date.now();
    const cursor = filter.cursor;
    const allow = filter.keys === undefined ? null : new Set(filter.keys);

    const matched: EntrySummary[] = [];
    for (const key of this.#sortedKeys()) {
      const record = restoredRecord(this, key);
      if (record === undefined) continue; // expired or redacted — not readable, not a row
      if (cursor !== undefined && key <= cursor) continue;
      if (filter.prefix !== undefined && !key.startsWith(filter.prefix)) continue;
      if (!matchesTags(record.tags, filter.tags)) continue;
      const remaining = record.ttlMs === null ? null : record.ttlMs - (now - record.storedAt);
      if (!matchesTtlRange(remaining, filter.ttlRange)) continue;
      if (allow !== null && !allow.has(key)) continue;

      const summary: EntrySummary = {
        key,
        ttlMs: remaining,
        tags: record.tags,
        size: record.size ?? estimateValueBytes(record.value),
      };
      if (filter.where !== undefined && !filter.where(summary)) continue;
      matched.push(summary);
    }

    const total = filter.withTotal ? matched.length : undefined;

    let rows = matched;
    let nextCursor: string | null = null;
    if (rows.length > filter.limit) {
      rows = rows.slice(0, filter.limit);
      nextCursor = rows[rows.length - 1]?.key ?? null;
    }

    let truncated = false;
    if (filter.maxEntries !== undefined && filter.maxEntries < rows.length) {
      rows = rows.slice(0, filter.maxEntries);
      truncated = true;
      nextCursor = rows[rows.length - 1]?.key ?? null;
    }

    if (!filter.includeValues) {
      return { items: rows, nextCursor, total, ...(truncated ? { truncated: true } : {}) };
    }

    const items: QueryValueRow<V2>[] = [];
    let bytes = 0;
    let capped = false;
    for (const row of rows) {
      const record = restoredRecord(this, row.key);
      if (record === undefined) continue;
      const size = row.size ?? estimateValueBytes(record.value);
      if (bytes + size > (filter.maxValueBytes as number)) {
        capped = true;
        break;
      }
      bytes += size;
      items.push({ ...row, value: record.value as V2, size });
    }
    if (capped) {
      truncated = true;
      // Only a cap can leave rows unseen; a record that vanished needs no re-anchor.
      if (items.length > 0) nextCursor = items[items.length - 1]!.key;
    }
    return { items, nextCursor, total, ...(truncated ? { truncated: true } : {}) };
  }

  /** The window holds everything in memory: the async query is the sync one, awaited. */
  async queryAsync<V2 = V>(filter: QueryOptions): Promise<QueryResult<V2>> {
    return this.query<V2>(filter);
  }

  #sortedKeys(): string[] {
    return restoredKeys(this).sort();
  }
}

// ------------------------------------------------------------------ helpers

/** `SetOptions.ttlMs` → a snapshot TTL: `undefined`, `0`, negatives and `NaN` mean "never". */
function snapshotTtl(ttlMs: number | undefined): number | null {
  if (ttlMs === undefined || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  return ttlMs;
}

/** Mirror of core's `matchesTags`: any/all/none ANDed, empty lists carry no constraint. */
function matchesTags(tags: readonly string[], filter?: QueryOptions['tags']): boolean {
  if (filter === undefined) return true;
  const any = filter.any ?? [];
  const all = filter.all ?? [];
  const none = filter.none ?? [];
  if (any.length > 0 && !any.some((tag) => tags.includes(tag))) return false;
  if (all.length > 0 && !all.every((tag) => tags.includes(tag))) return false;
  if (none.length > 0 && none.some((tag) => tags.includes(tag))) return false;
  return true;
}

/** Mirror of core's `matchesTtlRange`: a permanent entry has infinite remaining TTL. */
function matchesTtlRange(ttlMs: number | null, range?: QueryOptions['ttlRange']): boolean {
  if (range === undefined) return true;
  if (ttlMs === null) return range.max === undefined;
  if (range.min !== undefined && ttlMs < range.min) return false;
  if (range.max !== undefined && ttlMs > range.max) return false;
  return true;
}

/** `true` when at least one index-backed constraint was supplied. */
function hasIndexedConstraint(filter: QueryOptions): boolean {
  return (
    filter.prefix !== undefined ||
    filter.tags?.any !== undefined ||
    filter.tags?.all !== undefined ||
    filter.tags?.none !== undefined ||
    filter.ttlRange !== undefined ||
    filter.keys !== undefined ||
    filter.cursor !== undefined
  );
}

/**
 * Core's `assertQueryOptions`, mirrored message for message — this module cannot import
 * it (core's root entry is wasm-backed and never loads on a server), and a filter that
 * validates on one side of the swap must validate identically on the other. The one
 * omission is core's `indexes: true` gate, which lives in `query()` itself and which the
 * window deliberately does not enforce (see {@link SnapshotWindow.query}).
 */
function assertWindowQueryOptions(filter: QueryOptions): void {
  if (!Number.isInteger(filter.limit) || filter.limit < 1) {
    throw new RangeError('[blaze-cache] query() requires a positive integer `limit`.');
  }
  if (
    filter.maxEntries !== undefined &&
    (!Number.isInteger(filter.maxEntries) || filter.maxEntries < 1)
  ) {
    throw new RangeError(
      '[blaze-cache] `maxEntries` must be a positive integer when supplied (it bounds a page, so 0 would never make progress).',
    );
  }
  if (
    filter.maxValueBytes !== undefined &&
    (!Number.isFinite(filter.maxValueBytes) || filter.maxValueBytes < 0)
  ) {
    throw new RangeError('[blaze-cache] `maxValueBytes` must be a finite, non-negative number.');
  }
  if (filter.includeValues) {
    if (
      !Number.isFinite(filter.maxEntries) ||
      (filter.maxEntries as number) < 1 ||
      !Number.isFinite(filter.maxValueBytes) ||
      (filter.maxValueBytes as number) < 0
    ) {
      throw new TypeError(
        '[blaze-cache] includeValues: true requires finite `maxEntries` and `maxValueBytes` caps.',
      );
    }
  }
  if (filter.where !== undefined && !filter.fullScan) {
    throw new TypeError(
      '[blaze-cache] `where` requires `fullScan: true` with no indexed constraint.',
    );
  }
  if (filter.fullScan && hasIndexedConstraint({ ...filter, cursor: undefined })) {
    throw new TypeError(
      '[blaze-cache] `fullScan: true` cannot be combined with prefix/tags/ttlRange/keys.',
    );
  }
}

const HARD_BYTE_CAP = 64 * 1024;

/**
 * A copy of core's best-effort byte estimate — core's lives behind the root entry, which
 * this server-safe module must never import. Same rules, same caps: a hint for
 * `maxValueBytes`, never an audit, and every object walk is fenced.
 */
function estimateValueBytes(value: unknown, depth = 0): number {
  if (depth > 4) return 0;
  if (typeof value === 'string') return value.length * 2;
  if (typeof value === 'number') return 8;
  if (typeof value === 'boolean') return 4;
  if (typeof value === 'bigint') return 8;
  if (value === null || value === undefined) return 0;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  if (Array.isArray(value)) {
    let bytes = 0;
    for (let i = 0; i < value.length && bytes < HARD_BYTE_CAP; i += 1) {
      let item: unknown;
      try {
        item = value[i];
      } catch {
        continue;
      }
      bytes += estimateValueBytes(item, depth + 1);
    }
    return bytes;
  }
  if (typeof value === 'object') {
    let keys: string[];
    try {
      keys = Object.keys(value as object);
    } catch {
      return 0;
    }
    let bytes = 0;
    for (const key of keys) {
      if (bytes > HARD_BYTE_CAP) break;
      let property: unknown;
      try {
        property = (value as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      bytes += key.length * 2 + estimateValueBytes(property, depth + 1);
    }
    return bytes;
  }
  return 0;
}
