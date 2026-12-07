import type { QueryTagFilter, QueryTtlRange } from '../query.js';

/**
 * A row as written to durable storage.
 *
 * TTLs are stored **relative** (`ttlMs` left at write time) together with `storedAt`, so
 * restoring never depends on the two machines' clocks being in sync — only on elapsed time.
 */
export interface PersistedRecord<V = unknown> {
  key: string;
  value: V;
  tags: string[];
  /** TTL that was left when the record was written; `null` means "never expires". */
  ttlMs: number | null;
  /** `Date.now()` at the moment the record was written. */
  storedAt: number;
  /**
   * Best-effort byte size of `value` (from `SetOptions.sizeHint` or an estimate).
   * Optional: older rows and custom adapters may not carry it, in which case readers
   * fall back to estimating the value they already hold.
   */
  size?: number;
}

/**
 * The batch one flush wants to apply — what {@link CachePersistence.write} receives.
 *
 * The three parts are disjoint by construction (`remove` never contains a key the same
 * pass also saves), so an adapter may apply them in any order it likes as long as `clear`
 * is honoured **before** the other two.
 */
export interface PersistenceWriteOps {
  /** `true` when the namespace must be emptied before `save` lands. */
  clear?: boolean;
  /** Records to upsert (last write wins per key). */
  save: PersistedRecord[];
  /** Keys whose rows must be deleted. */
  remove: string[];
}

/**
 * The on-disk counterpart of `QueryOptions`' filter half: the constraints
 * {@link CachePersistence.scan} can answer straight from storage.
 *
 * It deliberately mirrors `prefix` / `tags: { any, all, none }` / `ttlRange` from
 * `query.ts` (same shapes, same AND semantics) so the async `queryAsync()` added in
 * Stage 4 can delegate to `scan()` without translating anything. What it leaves out is
 * everything that only makes sense in memory: `keys` allow-lists, `where`, `fullScan`,
 * `includeValues` and the byte/row caps — a disk scan is always metadata-only and always
 * bounded by `limit`.
 *
 * `ttlRange` keeps the `QueryTtlRange` meaning: **remaining** TTL in milliseconds, not the
 * absolute deadline. A `min` alone includes never-expiring rows (infinite remaining TTL);
 * any `max` excludes them. Because IndexedDB only indexes valid keys, never-expiring rows
 * carry `expiresAt: null` and are simply absent from the on-disk `expiresAt` index — the
 * built-in adapter accounts for that while scanning.
 */
export interface ScanFilter {
  /** Only keys starting with this prefix (matched on the composite primary key). */
  prefix?: string;
  /** Tag constraints, ANDed with the other filters — same semantics as `QueryTagFilter`. */
  tags?: QueryTagFilter;
  /** Remaining-TTL window in ms — same semantics as `QueryTtlRange`. */
  ttlRange?: QueryTtlRange;
}

/**
 * One matching row from {@link CachePersistence.scan} — **metadata only**.
 *
 * There is deliberately no `value` field: a scan must never structured-clone (or even
 * read) a stored payload, which is what makes paging a large cache cheap. `size` is the
 * best-effort byte estimate stamped on the metadata row at write time; `expiresAt` is the
 * absolute deadline in ms (`Date.now()` domain) or `null` for never-expiring rows.
 */
export interface ScanRow {
  key: string;
  tags: string[];
  ttlMs: number | null;
  storedAt: number;
  expiresAt: number | null;
  size?: number;
}

/** Paging controls for {@link CachePersistence.scan}. */
export interface ScanPageOptions {
  /**
   * Page size — a positive integer, required so no call can accidentally walk the whole
   * namespace (mirrors `QueryOptions.limit`).
   */
  limit: number;
  /**
   * The `nextCursor` of the previous page: the cache key of that page's last row.
   * Resumption restarts **after** it in ascending key order, so the anchor survives
   * deletion of the anchor key itself and of any row around it. It is opaque: pass the
   * value back unchanged.
   */
  cursor?: string;
}

/** One page of {@link CachePersistence.scan} results. */
export interface ScanPage {
  rows: ScanRow[];
  /**
   * The cache key of this page's last row when more matches follow — pass it back as
   * `cursor` for the next page; `null` when the walk is finished. A page is never
   * re-anchored on a row it did not return, so a full page with no further match still
   * reports `nextCursor: null` (the adapter looks one match ahead to know).
   */
  nextCursor: string | null;
  /**
   * `true` exactly when `limit` cut the page short while matches remained — the same
   * meaning as `QueryResult.truncated`, and implied by `nextCursor !== null`.
   */
  truncated: boolean;
}

/**
 * Pluggable storage backend used for write-through persistence.
 *
 * {@link indexedDbPersistence} ships with the package, but the interface is deliberately
 * tiny: a `localStorage` adapter is ~40 lines.
 */
export interface CachePersistence {
  /** Reads every record for this cache's namespace. Called once, during startup. */
  load(): Promise<PersistedRecord[]>;
  /** Upserts records. Called on each (debounced) flush. */
  save(records: PersistedRecord[]): Promise<void>;
  /** Deletes records by key. */
  remove(keys: string[]): Promise<void>;
  /** Deletes every record belonging to this cache (other namespaces are left alone). */
  clear(): Promise<void>;
  /**
   * Every record key currently stored for this cache's namespace.
   *
   * Optional, and only needed for reconciliation: the wasm core drops entries on its own —
   * a capacity eviction or a lapsed TTL never produces a change event — so those rows would
   * otherwise sit in storage until quota runs out. A flush compares this list against the
   * live keys and calls {@link CachePersistence.remove} for the difference.
   *
   * Adapters that do not implement it keep working exactly as before; they simply skip the
   * diff, and any explicit `delete`/`invalidateTags`/`prune` still reaches `remove`.
   */
  keys?(): Promise<string[]>;
  /**
   * One page of **metadata-only** entries straight from storage, in ascending key order.
   *
   * Optional, like `keys`/`write` — a custom adapter that has no indexes, no cursor and no
   * use for a paged entry table can simply omit it, and everything that only needs
   * `load`/`save`/`remove`/`clear` keeps working unchanged. Consumers must treat a missing
   * `scan` as "this backend cannot page" (Stage 4's `queryAsync()` and the devtools entry
   * table fall back to `load()` + in-memory filtering, which is the pre-scan behaviour).
   *
   * Contract when present:
   *
   * * **Metadata rows only.** The returned {@link ScanRow}s never carry a `value` — a scan
   *   must not read, clone or ship stored payloads, only the small row beside them.
   * * **On-disk filtering.** `prefix`/`tags`/`ttlRange` are answered by key ranges and
   *   index cursors (never a `getAll()` over the namespace), so a 100k-entry cache pages
   *   without materialising 100k rows. `queryAsync()` relies on this to stay O(page).
   * * **Paging.** `limit` bounds the page; `nextCursor` is the opaque cache key of the
   *   last row (ascending key order) and survives mutations around the anchor. Pass it
   *   back as `cursor` until it comes back `null`.
   * * **Ordering/consistency.** Rows come back sorted by their stored key; rows written or
   *   removed while paging may or may not be seen by later pages, but rows already
   *   returned are never duplicated by resuming.
   */
  scan?(filter: ScanFilter, options: ScanPageOptions): Promise<ScanPage>;
  /**
   * Reads a single persisted record by key. Optional; used by tiered `getAsync()` to load
   * a value on demand without scanning the whole namespace.
   */
  get?(key: string): Promise<PersistedRecord | undefined>;
  /**
   * Applies a whole flush — `clear` + `save` + `remove` — as **one unit of work**.
   *
   * Optional. When present the cache hands the entire batch over instead of calling
   * `clear`/`save`/`remove` separately, which turns a flush of up to three IndexedDB
   * transactions into one. The adapter must make the batch atomic: either every part
   * lands or none does (the built-in adapter aborts its transaction on failure).
   */
  write?(ops: PersistenceWriteOps): Promise<void>;
  /**
   * Adopts a new persistence **generation** — the session/account token that isolates
   * one login from the next. Optional.
   *
   * Called by `cache.persistence.rotate(generation)` *after* the cache has already
   * invalidated every queued and in-flight operation from the previous generation.
   * Implementations must guarantee that an operation already in flight continues to
   * read and write the **previous** generation's bucket (the built-in adapter snapshots
   * its effective namespace per operation, so a late write lands there and is invisible
   * to the new generation). Rows already stored are left alone — call `clear()` before
   * `rotate()` to wipe them.
   *
   * Adapters without it still get the cache-level protection (queued and in-flight
   * flushes are dropped on rotation), but their stored rows are not namespaced by
   * generation.
   */
  rotate?(generation: string): void | Promise<void>;
  /** Releases any underlying handle. */
  close?(): void | Promise<void>;
}

/** How queued writes reach storage. */
export type PersistenceWriteMode =
  /** Coalesce writes and flush once the debounce window (`debounceMs`) elapses. */
  | 'debounce'
  /** Flush on the next task after a mutation — no debounce window. */
  | 'immediate';

/** The phase a {@link PersistenceActivity} `error` event belongs to. */
export type PersistenceErrorPhase = 'hydrate' | 'flush' | 'clear' | 'rotate';

/**
 * Persistence activity, as reported by the `onActivity` option.
 *
 * The observability channel for the write-through layer: hydrate start/finish, flush
 * start/finish, a flush invalidated by a generation change, and contained errors. It is
 * deliberately separate from the cache's event bus — persistence activity is not a cache
 * mutation, and wildcard listeners must not start waking up for it.
 */
export type PersistenceActivity =
  | { type: 'hydrate-start'; generation: string }
  | {
      type: 'hydrate-finish';
      generation: string;
      /** Records that made it into memory. Always `0` for a tiered (metadata-only) hydrate. */
      restored: number;
      /** Records skipped (malformed, expired, unreadable). */
      skipped: number;
      /**
       * Rows indexed without their values — present only on a tiered hydrate, where
       * `restored` is `0` by design and this is the count of rows walked instead.
       */
      metadata?: number;
      durationMs: number;
    }
  /** The generation changed while a hydrate was loading — its records were discarded. */
  | { type: 'hydrate-abort'; generation: string }
  | { type: 'flush-start'; generation: string; records: number }
  | { type: 'flush-finish'; generation: string; records: number; durationMs: number }
  /** The generation changed mid-flush — the pass' claimed work was dropped. */
  | { type: 'flush-abort'; generation: string }
  | { type: 'rotate'; generation: string }
  | { type: 'error'; phase: PersistenceErrorPhase; error: unknown };

/**
 * A snapshot of persistence's current state and cumulative counters — what
 * `cache.persistence.stats()` returns.
 *
 * The counters are cumulative for the lifetime of the cache instance; the `last*`
 * timestamps are `Date.now()` values (or `null` when the phase has not run yet).
 */
export interface PersistenceStats {
  /** `false` when persistence was never attached (or was disabled after a startup failure). */
  enabled: boolean;
  /** The configured namespace — `'default'` when none was given. */
  namespace: string;
  /** The current session generation; `''` when no generation is in use. */
  generation: string;
  /** Writes queued right now: dirty keys + pending deletes (+1 for a pending full clear). */
  pending: number;
  /** Hydrates that completed. */
  hydrates: number;
  /** Records restored into memory across all hydrates. */
  restored: number;
  /**
   * Rows indexed by tiered (metadata-only) hydrates, where no value entered memory.
   * Absent until such a hydrate runs — non-tiered hydrates restore, they do not index.
   */
  metadata?: number;
  /** Records skipped across all hydrates — malformed, expired or unreadable. */
  skipped: number;
  /** Flush passes that completed. */
  flushes: number;
  /** Records written across all completed flushes. */
  recordsWritten: number;
  /** Flushes/hydrates dropped because the generation changed mid-flight. */
  aborted: number;
  /** Successful {@link PersistenceControl.rotate} calls. */
  rotations: number;
  /** Failures the cache saw (they still reject the awaited call, when there is one). */
  errors: number;
  /** The most recent failure, or `null`. */
  lastError: unknown;
  /** `Date.now()` of the last completed flush, or `null`. */
  lastFlushAt: number | null;
  /** `Date.now()` of the last completed hydrate, or `null`. */
  lastHydrateAt: number | null;
}

/**
 * The persistence control surface — `cache.persistence`.
 *
 * Every method is safe to call on a cache created without persistence: they resolve as
 * no-ops and `stats()` reports `enabled: false`, so application code never has to branch.
 */
export interface PersistenceControl {
  /** `true` while a storage adapter is attached. */
  readonly enabled: boolean;
  /** The current session generation; `''` when none is in use. */
  readonly generation: string;
  /** Writes pending changes to storage now — same as `cache.flush()`. */
  flush(): Promise<void>;
  /**
   * Empties this namespace in storage **and** drops every queued write, without touching
   * the cache's memory. Rows written by other namespaces are left alone.
   */
  clear(): Promise<void>;
  /**
   * Reloads stored records into memory (merge, not replace: memory-only entries survive).
   * A queued full-clear that predates the call is dropped — storage was just adopted
   * as-is, and clearing it again would contradict that.
   */
  hydrate(): Promise<void>;
  /** A snapshot of persistence's state and counters. */
  stats(): PersistenceStats;
  /**
   * The origin's storage pressure — `navigator.storage.estimate()`, wrapped.
   *
   * `usage`/`quota` are origin-wide (all storage this site may use, not just this
   * namespace), which is exactly what a `QuotaExceededError` reacts to. Resolves `null`
   * where the API does not exist (Node, insecure contexts, older engines) and never
   * rejects, so `estimate()` is safe to poll from a UI or a reclamation policy.
   */
  estimate(): Promise<StorageEstimate | null>;
  /**
   * Asks the browser to persist this origin's storage against automatic eviction
   * (`navigator.storage.persist()`), the strongest hint available that the dataset
   * should survive browser pressure.
   *
   * Resolves `true` when granted, `false` when the user/agent refused, and `null` where
   * the API does not exist. Grants are remembered by the browser across visits and may
   * be revoked — call it again from a user gesture if persistence matters to you.
   */
  persist(): Promise<boolean | null>;
  /**
   * Paged, metadata-only read from the attached adapter, when it supports one.
   *
   * Present only when `CachePersistence.scan` exists — a getter on the control object, so
   * a custom adapter without it keeps working and consumers can feature-detect cleanly.
   * Devtools uses it for the entry table; `queryAsync()` delegates here too.
   */
  scan?: (filter: ScanFilter, options: ScanPageOptions) => Promise<ScanPage>;
  /**
   * Reads a single persisted record by key, when the adapter supports point lookups.
   * Present only when `CachePersistence.get` exists. Used by tiered `getAsync()`.
   */
  get?: (key: string) => Promise<PersistedRecord | undefined>;
  /**
   * Rotates the persistence generation — call this on logout/login.
   *
   * Invalidates every write queued by the previous session **and** every operation still
   * in flight (a late save can no longer repopulate the next session's storage), then
   * hands the new generation to the adapter. Memory is left alone: pair it with
   * `cache.clear()` for a full account switch.
   */
  rotate(generation: string): Promise<void>;
}

/** IndexedDB connection settings. */
export interface IndexedDbOptions {
  /** Database name. Default `'blaze-cache'`. */
  database?: string;
  /** Object store name. Default `'entries'`. */
  store?: string;
  /**
   * Key prefix isolating this cache from other caches in the same store.
   * Default `'default'`.
   *
   * Must not contain a NUL character (`\0`) — it is the separator the composite primary
   * key is built from. For per-account isolation prefer {@link generation}, which can be
   * rotated in place; baking the account into the namespace also works but orphans the
   * previous account's rows instead of keeping them one rotation away.
   */
  namespace?: string;
  /**
   * Session/account token folded into the stored key space, isolating one login from the
   * next. Default `''` (the plain namespace, exactly as before generations existed).
   *
   * Rows written under one generation are invisible to every other: `load`, `keys`,
   * `clear` and a late in-flight write all stay inside the bucket they started in.
   * Change it through `cache.persistence.rotate()` rather than by hand.
   */
  generation?: string;
}

/**
 * Every option `createCache({ persistence })` accepts — one shape for the built-in
 * IndexedDB adapter and for custom {@link CachePersistence} adapters alike.
 *
 * ```ts
 * const cache = await createCache({
 *   persistence: {
 *     namespace: 'app:v1',        // isolate this cache from others in the database
 *     debounceMs: 50,             // coalesce writes for 50 ms before hitting storage
 *     maxEntries: 2000,           // cap on records written by a single flush
 *     restoreExpired: false,      // never resurrect records that expired while away
 *     writeMode: 'debounce',      // or 'immediate' — flush on the next task
 *     onError: (err) => report(err),       // failures nobody awaited
 *     onActivity: (a) => debug(a),         // hydrate/flush/rotate lifecycle
 *   },
 * });
 * ```
 */
export interface PersistenceOptions extends IndexedDbOptions {
  /**
   * Custom storage implementation. Omit it (keeping `namespace`/`database`/…) to use the
   * built-in IndexedDB adapter.
   */
  adapter?: CachePersistence;
  /**
   * How long a write waits for more writes before reaching storage. Default `400`.
   * Must be a finite number `>= 0`.
   *
   * The window is where write coalescing happens: repeated writes to the same key inside
   * it produce **one** row, with the final value.
   */
  debounceMs?: number;
  /**
   * Legacy spelling of {@link debounceMs}. Keep one of the two — passing both with
   * different values throws a `RangeError` from `create`.
   *
   * @deprecated Rename to `debounceMs`; this alias still works and will keep working.
   */
  flushDelayMs?: number;
  /**
   * Upper bound on the records a single flush writes (the newest `maxEntries` dirty keys
   * win). Default `2000`. Must be an integer `>= 1`.
   */
  maxEntries?: number;
  /**
   * Legacy spelling of {@link maxEntries}. Keep one of the two — passing both with
   * different values throws a `RangeError` from `create`.
   *
   * @deprecated Rename to `maxEntries`; this alias still works and will keep working.
   */
  maxRecords?: number;
  /**
   * Whether records whose TTL elapsed while the tab was away are restored on hydrate.
   * Default `false` — an expired record stays gone.
   *
   * `true` restores them with their **original TTL window restarted from now** (fresh,
   * but not forever). It is never restored with the expired remainder: a non-positive
   * TTL reads as "never expires" to the wasm core, which would turn a dead record into
   * an immortal one.
   */
  restoreExpired?: boolean;
  /**
   * `'debounce'` (default) waits {@link debounceMs} before writing;
   * `'immediate'` flushes on the next task after a mutation — no debounce window, while
   * still coalescing everything written within the current task into one pass.
   */
  writeMode?: PersistenceWriteMode;
  /**
   * Called for persistence failures **nobody awaited** — the debounced timer's flush, the
   * pagehide flush, and a startup that had to fall back to memory-only. Awaited calls
   * (`flush()`, `clear()`, `hydrate()`, `rotate()`) still reject with the same error, so
   * treat this as an observability hook rather than the only error path.
   *
   * When absent, those failures go to `console.error` as before.
   */
  onError?: (error: unknown) => void;
  /**
   * Called for persistence activity: hydrate start/finish, flush start/finish, passes
   * aborted by a {@link PersistenceControl.rotate}, rotations and errors. See
   * {@link PersistenceActivity} for the exact shapes.
   *
   * This channel is separate from the cache's event bus on purpose: persistence activity
   * is not a cache mutation, and a wildcard `cache.on(listener)` must not start waking
   * up for it. An observer that throws is isolated (logged, never propagated).
   */
  onActivity?: (activity: PersistenceActivity) => void;
  /**
   * Opt in to tiered offline storage (0.5.0-beta.4): IndexedDB is the source of truth and
   * the in-memory cache is a bounded working set. Hydration loads metadata only; values
   * are fetched on demand via `cache.getAsync()` / `cache.queryAsync()`. `get()` and
   * `query()` stay synchronous and memory-only. Off by default.
   */
  tiered?: boolean;
  /**
   * Approximate byte budget for values kept in the in-memory working set when `tiered` is
   * on. When exceeded, the cache flushes dirty entries and evicts from memory (never
   * losing data). JS object sizes are not observable — pass `sizeHint` on `set()` for
   * opaque values; otherwise a best-effort estimate is used (and may be `0`).
   */
  maxBytes?: number;
  /**
   * Disk-side budget for **stored** rows when `tiered` is on — the counterpart of
   * `maxBytes`, which bounds memory. Ignored when `tiered` is off.
   *
   * After every flush the cache reclaims storage back inside the budget: expired rows go
   * first (pure waste), then the oldest rows by write time until the estimate fits —
   * a TTL-first, age-ordered policy. Queued writes are never reclaimed: their only copy
   * is the buffer. A reclaimed row that is still resident stays in memory as a
   * memory-only value; when the working set later evicts it, it is gone — that is the
   * trade a disk budget makes, the same way `capacity` trades entries away.
   *
   * A `QuotaExceededError` runs the same reclamation (expired first, then oldest) before
   * giving up, so a merely-full origin recovers instead of degrading to memory-only.
   * Only when nothing can be reclaimed does the cache detach storage.
   *
   * Needs an adapter with `scan()` (the built-in IndexedDB one has it); without it the
   * budget simply cannot be enforced and reclamation reports `0`.
   */
  maxDiskBytes?: number;
}
