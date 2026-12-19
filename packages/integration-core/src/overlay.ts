/**
 * The restored-record overlay: snapshot records staged **beside** a cache, never in it.
 *
 * This module owns the store and the eviction rules; `snapshot.ts` is the public face of
 * the same machinery (`restoreSnapshot`, `readThrough`, `evictRestored`, …). It is split
 * out because two readers need it from different entry points — `readAsyncState` in the
 * runtime barrel and every function in the server-safe `/snapshot` subpath — and the
 * overlay must be *one* map per cache, not one per entry point.
 *
 * ## Why records are evicted
 *
 * A staged record is a **read fallback**: `readThrough` serves it only while the live
 * cache does not have the key. Once the cache removes that key, the fallback would
 * otherwise resurrect it — a `cache.delete` followed by a read returning the pre-delete
 * value. {@link syncListener} therefore attaches one wildcard listener while records are
 * staged, and it evicts on every event that means "this key is gone":
 *
 * | Event | Payload | Evicts |
 * | --- | --- | --- |
 * | `delete`, `evict`, `expire`, `remote-delete` | `{ key }` | that key |
 * | `invalidate` | `{ keys, tags }` | those keys, **plus** every staged record carrying those tags |
 * | `prune` | `{ keys }` | those keys |
 * | `clear`, `remote-clear` | — | everything |
 *
 * `set`/`remote-set` are *not* evictions — `readThrough` already prefers the live value —
 * and `remote-invalidate` is keyless by design: the local cache removed nothing, so the
 * overlay mirrors it and keeps its records.
 *
 * The listener is attached **only while the overlay is non-empty**. A wildcard listener
 * counts as a change consumer, which switches the wasm core's drop log on; an idle
 * listener would pay for that forever.
 *
 * @packageDocumentation
 */

import type { CacheEvent } from '@blaze-cache/core';

/** One record as it is stored in a snapshot — every field normalized and required. */
export interface SnapshotRecord {
  key: string;
  value: unknown;
  tags: string[];
  /** TTL left **at write/capture time** (`null` = never expires), as core persists it. */
  ttlMs: number | null;
  /** `Date.now()` when the record was written or captured. Used to break restore ties. */
  storedAt: number;
  size?: number;
  /** Present only on a record whose value was dropped by redaction. Never restored. */
  redacted?: boolean;
}

/** The overlay beside one cache. */
interface Overlay {
  /** `key → staged record`, insertion-ordered. */
  readonly records: Map<string, SnapshotRecord>;
  /** `true` while the removal listener is registered on the cache. */
  listening: boolean;
  /** What `cache.on(...)` returned for the removal listener, when it returned anything. */
  stop?: () => void;
}

/**
 * The overlay beside one cache: `key → staged record`.
 *
 * A `WeakMap` keyed by the cache instance, so the staged records live exactly as long as
 * that cache and are never visible to another one. This is not a record store — records
 * are handed to {@link restoreSnapshot} on every call, never read back from here by
 * anything but that cache's own readers.
 */
const OVERLAYS = new WeakMap<object, Overlay>();

/** The overlay entry for `cache`, if one exists. */
export function overlayOf(cache: object): Overlay | undefined {
  return OVERLAYS.get(cache);
}

/** The overlay entry for `cache`, creating it when absent. */
export function ensureOverlay(cache: object): Overlay {
  const existing = OVERLAYS.get(cache);
  if (existing !== undefined) return existing;
  const created: Overlay = { records: new Map(), listening: false };
  OVERLAYS.set(cache, created);
  return created;
}

/**
 * The staged record for `key`, or `undefined`.
 *
 * Redacted records are refused here exactly as they are at restore time, and so are
 * **expired** ones — a record carries the TTL left when it was written, so `storedAt +
 * ttlMs` is the instant it stops being readable. One check, in one place, keeps every
 * reader (`readThrough`, `readRestored`, `readAsyncState`) and `query()` agreeing.
 */
export function stagedRecord(cache: object, key: string): SnapshotRecord | undefined {
  const record = OVERLAYS.get(cache)?.records.get(key);
  if (record === undefined || record.redacted === true) return undefined;
  if (record.ttlMs !== null && record.storedAt + record.ttlMs <= Date.now()) return undefined;
  return record;
}

/**
 * Evicts every staged record matching `match`, returning how many went.
 *
 * This is the escape hatch for removals the cache **cannot announce**: core's `delete`
 * emits nothing when the key was never resident, and `invalidateTags` emits only when it
 * removed something — yet both must be able to drop a staged record, or a snapshot-only
 * key would be undeletable. Callers that remove keys the cache may not hold (a binding
 * replaying writes made before the cache existed) evict explicitly, right after the call.
 */
export function evictWhere(cache: object, match: (record: SnapshotRecord) => boolean): number {
  const overlay = OVERLAYS.get(cache);
  if (overlay === undefined) return 0;

  let removed = 0;
  for (const [key, record] of overlay.records) {
    if (match(record)) {
      overlay.records.delete(key);
      removed += 1;
    }
  }
  if (removed > 0) syncListener(cache, overlay);
  return removed;
}

/** Forgets every staged record for `cache` and detaches the removal listener. */
export function dropOverlay(cache: object): void {
  const overlay = OVERLAYS.get(cache);
  if (overlay === undefined) return;
  detach(overlay);
  OVERLAYS.delete(cache);
}

/**
 * Keeps the removal listener in step with the overlay: attached while records exist,
 * detached the moment the last one goes.
 */
export function syncListener(cache: object, overlay: Overlay): void {
  if (overlay.records.size > 0) {
    if (!overlay.listening) attach(cache, overlay);
  } else if (overlay.listening) {
    detach(overlay);
  }
}

/** The one member the removal listener needs — structurally, so test doubles can opt in. */
interface WildcardOwner {
  on(listener: (event: CacheEvent) => void): void | (() => void);
}

function attach(cache: object, overlay: Overlay): void {
  overlay.listening = true;
  const owner = cache as Partial<WildcardOwner>;
  // A duck-typed cache without `on` (a test double) simply does not get eviction — the
  // overlay then behaves exactly as it did before this listener existed.
  if (typeof owner.on !== 'function') return;
  const stop = owner.on((event) => evictOn(cache, event));
  if (typeof stop === 'function') overlay.stop = stop;
}

function detach(overlay: Overlay): void {
  overlay.listening = false;
  const stop = overlay.stop;
  overlay.stop = undefined;
  stop?.();
}

/** Applies one cache event to the overlay — see the table in this module's doc. */
function evictOn(cache: object, event: CacheEvent): void {
  switch (event.type) {
    case 'delete':
    case 'evict':
    case 'expire':
    case 'remote-delete':
      evictWhere(cache, (record) => record.key === event.key);
      break;
    case 'invalidate': {
      // `invalidate` names both what it removed and which tags it worked on: a staged
      // record was never live, so it will not be in `keys` — but a tag the app just
      // invalidated applies to it exactly as it did to the live entries.
      const keys = new Set(event.keys);
      const tags = new Set(event.tags);
      evictWhere(
        cache,
        (record) => keys.has(record.key) || record.tags.some((tag) => tags.has(tag)),
      );
      break;
    }
    case 'prune': {
      const keys = new Set(event.keys);
      evictWhere(cache, (record) => keys.has(record.key));
      break;
    }
    case 'clear':
    case 'remote-clear':
      dropOverlay(cache);
      break;
    default:
      // `set`/`remote-set` are shadowed by the live value on the next read, `touch` only
      // renews a deadline, `hit`/`miss` are reads, and a keyless `remote-invalidate`
      // removed nothing locally — see the module doc for why each is left alone.
      break;
  }
}
