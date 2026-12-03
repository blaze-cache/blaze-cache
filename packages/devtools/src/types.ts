/** Shared public types for `@blaze-cache/devtools`. */
import type {
  CacheEntry,
  CacheEvent,
  CacheStats,
  PersistenceStats,
  QueryOptions,
  QueryResult,
  SetOptions,
  TouchOptions,
} from '@blaze-cache/core';

import type { DevtoolsActions } from './actions.js';

import type { DevtoolsEnvelope } from './protocol.js';
import type { ValueSummary } from './summarizer.js';

/** How values are rendered in a snapshot. `full` is an explicit opt-in and still cloned. */
export type DevtoolsValueMode = 'summary' | 'none' | 'full';

/**
 * The structural surface devtools needs from a cache. `BlazeCache` satisfies it, and so can
 * a test double — no import from the wasm entry is needed at runtime.
 */
export interface DevtoolsCacheLike {
  on(listener: (event: CacheEvent) => void): () => void;
  /**
   * Optional: unsubscribe one listener by identity. Preferred at detach time — the
   * unsubscribed function `on()` returns closes over the cache's event bus, and the bus
   * closes over the cache, so holding that closure would pin the cache for as long as the
   * registry lives. Caches without `off()` fall back to the `on()` unsub (its only handle).
   */
  off?(listener: (event: CacheEvent) => void): void;
  stats(): CacheStats;
  size(): number;
  capacity(): number;
  keys(): string[];
  entry(key: string): CacheEntry | undefined;
  entries(): CacheEntry[];
  ttl(key: string): number | undefined;
  tagsOf(key: string): string[];
  /** Optional: present on caches created with persistence. */
  persistence?: { stats(): PersistenceStats };
  /** Optional: present on caches created with `indexes: true`. */
  query?(filter: QueryOptions): QueryResult;
  /** Optional: used for value summaries without recording hits. */
  peek?(key: string): unknown;
}

/**
 * The persistence control as actions see it — {@link DevtoolsCacheLike.persistence} with
 * the three operations a panel can run. A cache created without `persistence` has no such
 * property, and every action reports that rather than degrading to a silent no-op.
 */
export interface DevtoolsPersistenceLike {
  stats(): PersistenceStats;
  readonly enabled: boolean;
  readonly generation: string;
  flush(): Promise<void>;
  clear(): Promise<void>;
  hydrate(): Promise<void>;
  rotate(generation: string): Promise<void>;
  /**
   * Optional paged, metadata-only disk read (0.5.0-beta.2, `CachePersistence.scan`).
   *
   * Present on caches whose adapter implements it — the built-in IndexedDB adapter does.
   * The panel reads entries through it so a 100k-row cache never materialises a 100k-row
   * array; a cache without it falls back to the bounded snapshot. Values are never part of
   * a page: the inspector summarizes what the metadata row points at, lazily.
   */
  scan?(
    filter: DevtoolsScanFilter,
    options: { cursor?: string; limit: number },
  ): Promise<DevtoolsScanPage>;
}

/** On-disk page filter — the metadata-only subset of the query contract a panel needs. */
export interface DevtoolsScanFilter {
  prefix?: string;
  /** ANDed tag constraints, same semantics as `QueryTagFilter`. */
  tags?: { any?: readonly string[]; all?: readonly string[]; none?: readonly string[] };
  /** Remaining-TTL window in ms — the expiry filter, same semantics as `QueryTtlRange`. */
  ttlRange?: { min?: number; max?: number };
  /** Optional allow-list: only these keys are considered. */
  keys?: readonly string[];
}

/** One metadata row from {@link DevtoolsPersistenceLike.scan}. Never carries a value. */
export interface DevtoolsScanRow {
  key: string;
  tags: string[];
  /** Remaining TTL in ms, or `null` for a permanent entry. */
  ttlMs: number | null;
  /** Absolute expiry as epoch ms, or `null` for a permanent entry. */
  expiresAt: number | null;
  /** `Date.now()` at write time. */
  storedAt: number;
  /** Approximate byte size when known; absent for opaque externrefs without a size hint. */
  size?: number;
}

/** One page of metadata rows. `nextCursor` is the opaque last-key anchor, `null` when done. */
export interface DevtoolsScanPage {
  rows: DevtoolsScanRow[];
  nextCursor: string | null;
  /** `true` when `limit` cut the page short. Present on the built-in adapter. */
  truncated?: boolean;
}

/**
 * The surface the 12 panel actions need: {@link DevtoolsCacheLike} plus the mutating
 * methods. `BlazeCache` satisfies it; a read-only double deliberately does not, and
 * {@link createActions} says so with one clear error instead of failing per call.
 *
 * Every method matches the cache's own signature — no wrapper logic, so a panel action
 * reaches 0.4.0's multi-tab broadcast through exactly the path a local write takes.
 */
export interface DevtoolsMutableCacheLike extends DevtoolsCacheLike {
  set(key: string, value: unknown, options?: SetOptions): void;
  delete(key: string): boolean;
  clear(): void;
  invalidateTags(...tags: string[]): string[];
  prune(): string[];
  touch(key: string, options?: TouchOptions): boolean;
  resetStats(): void;
  persistence?: DevtoolsPersistenceLike;
}

/** One event in the ring buffer. Never carries the live value. */
export interface DevtoolsEvent {
  type: string;
  key?: string;
  ts: number;
  tabId: string;
  clientId: string;
}

/** Options for {@link attach}. */
export interface AttachOptions {
  label?: string;
  /** Extends the default-on redaction patterns from `@blaze-cache/core/shared`; the built-in deny-list always applies. */
  redactKeys?: readonly RegExp[];
  /** Default `summary`. `full` is an explicit opt-in and returns clones, never live refs. */
  valueMode?: DevtoolsValueMode;
  /** Ring-buffer size for this handle. Default `500`. */
  maxEvents?: number;
}

/** One summarized entry in a snapshot. */
export interface SnapshotEntry {
  key: string;
  ttlMs: number | null;
  tags: string[];
  value: ValueSummary;
}

/** Payload of a `snapshot` message. */
export interface DevtoolsSnapshotPayload {
  label?: string;
  stats: CacheStats;
  size: number;
  capacity: number;
  totalEntries: number | undefined;
  entries: SnapshotEntry[];
  truncated: { entries: boolean; bytes: boolean };
  persistence: PersistenceStats | null;
}

/** A complete, versioned snapshot message. */
export type DevtoolsSnapshot = DevtoolsEnvelope<DevtoolsSnapshotPayload>;

/** Options for an on-demand snapshot. */
export interface SnapshotOptions {
  /** Maximum rows. Default `100`. */
  maxEntries?: number;
  /** Maximum estimated summary bytes. Default `64 * 1024`. */
  maxValueBytes?: number;
  /** Overrides the handle's `valueMode` for this snapshot. */
  valueMode?: DevtoolsValueMode;
  /**
   * Skip entry rows entirely (default `false`). A paged panel that has `scan()` uses this:
   * it still gets stats, capacity and persistence counters, but neither `query()` nor
   * `entries()` is asked for a whole-cache array. `totalEntries` comes from `size()`.
   */
  noEntries?: boolean;
}

/**
 * Hands one slice of work to the environment: `requestIdleCallback` in a document, a
 * `setTimeout(0)` turn elsewhere. Injectable so tests can count slices deterministically.
 */
export type IdleScheduler = (task: () => void) => void;

/** Build-mechanics controls for {@link DevtoolsHandle.snapshotAsync}. */
export interface IdleSnapshotControl {
  /** Checked between slices; `true` stops the build and resolves `null`. */
  aborted?(): boolean;
  /** Slice scheduler. Default: `requestIdleCallback`, else `setTimeout(0)`. */
  scheduler?: IdleScheduler;
  /** Hard row cap per slice. Default 64. */
  sliceRows?: number;
  /** Hard time cap per slice, in milliseconds. Default 4. */
  sliceMs?: number;
}

/** A live attachment. Detach exactly once; after that the handle is a no-op. */
export interface DevtoolsHandle {
  readonly cacheId: string;
  readonly clientId: string;
  readonly label: string | undefined;
  /** `true` until `detach()` / `dispose()`. */
  readonly active: boolean;
  /** The observed cache — a weak reference under the hood. */
  deref(): DevtoolsCacheLike | undefined;
  /** Builds a bounded snapshot on demand; never called on the hot path. */
  snapshot(options?: SnapshotOptions): DevtoolsSnapshot;
  /**
   * The idle-sliced twin of {@link snapshot}: the same envelope, produced in bounded
   * slices so inspecting a large cache never blocks input. The first slice runs
   * synchronously; the rest wait for `control.scheduler` (idle callbacks, or `setTimeout`
   * where those do not exist). Resolves `null` when `control.aborted()` reports true —
   * the caller discards it instead of rendering superseded work.
   */
  snapshotAsync(
    options?: SnapshotOptions,
    control?: IdleSnapshotControl,
  ): Promise<DevtoolsSnapshot | null>;
  /** Recent events, oldest first. */
  events(): readonly DevtoolsEvent[];
  /** Subscribes to new events on this handle. Returns an unsubscribe function. */
  onEvent(listener: (event: DevtoolsEvent) => void): () => void;
  /**
   * The 12 panel actions bound to the observed cache (0.5.0-beta.2). Throws when the
   * cache has been collected, or when it exposes no mutating surface. The bundle stays
   * valid across `detach()` — actions are a capability of the cache, not of the observer.
   */
  actions(): DevtoolsActions;
  /** Removes this handle's listener, restoring the cache's prior drop-log state. */
  detach(): void;
}
