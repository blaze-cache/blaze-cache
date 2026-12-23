/**
 * The per-request server cache: a small, synchronous `BlazeCache`-shaped facade over the
 * records a `load` function bridged with `makeSnapshotFromRecords`.
 *
 * During SSR there is no wasm and no IndexedDB — there is only *this request's* data.
 * The facade gives every server-rendered `blazeStore`/`blazeQueryStore` something honest
 * to read (the exact records the server passed to the client), so the same component
 * renders isomorphically: server from this facade, client from the restored snapshot
 * overlay, both from the same values by the same reference rules.
 *
 * ## Guarantees
 *
 * * **No wasm, no IndexedDB, no module singleton.** Every field lives on the instance —
 *   two concurrent SSR requests share nothing, which is what keeps a per-request
 *   snapshot per-request (the cross-request leakage risk in the roadmap).
 * * **Read-mostly, writes are local.** `set`/`delete`/`clear`/`invalidateTags` apply to
 *   this instance only, broadcasting to the views mounted during this render — they
 *   never reach storage or another tab, because there is none.
 * * **Query semantics mirror core**: ascending key order, last-key cursors, exact tag
 *   matching, core's `ttlRange` and `where`/`fullScan` guards — so a page the server
 *   paginated matches the page the client's real cache answers with.
 *
 * @packageDocumentation
 */

import type {
  BlazeCache,
  CacheEvent,
  QueryOptions,
  QueryResult,
  SetOptions,
} from '@blaze-cache/core';
import { SNAPSHOT_VERSION, type Snapshot } from '@blaze-cache/integration-core/snapshot';

/** One live row: the snapshot's record shape plus the tags the query path wants. */
interface Row<V> {
  key: string;
  value: V;
  tags: string[];
  /** Remaining TTL in ms, or `null` for a permanent entry (as core reports it). */
  ttlMs: number | null;
  /** `Date.now()` at write/stage time — the restore tie-breaker. */
  storedAt: number;
  /**
   * `true` when the row came from a snapshot. A later restore may replace a staged row
   * with a newer one, but never a **local write** — live data beats a rendered snapshot,
   * exactly like the real cache's insert-if-absent restore.
   */
  staged: boolean;
  size?: number;
}

/**
 * `true` for a well-formed snapshot of the version this build reads — the same check
 * `restoreSnapshot` performs, restated here because this facade stages records itself
 * (it cannot call `restoreSnapshot`: that writes into an overlay beside a *real* cache).
 */
function isRestorableSnapshot(snapshot: unknown): snapshot is Snapshot {
  if (typeof snapshot !== 'object' || snapshot === null) return false;
  const candidate = snapshot as Partial<Snapshot>;
  return candidate.version === SNAPSHOT_VERSION && Array.isArray(candidate.records);
}

/** core's exact `limit` guard, so a bad filter fails identically on both sides. */
function assertLimit(filter: QueryOptions): void {
  if (!Number.isInteger(filter.limit) || filter.limit < 1) {
    throw new RangeError('[blaze-cache] query() requires a positive integer `limit`.');
  }
}

/** core's `where` guard — a filter core rejects as a setup error must not succeed here. */
function assertWhere(filter: QueryOptions): void {
  if (filter.where !== undefined && filter.fullScan !== true) {
    throw new TypeError(
      '[blaze-cache] `where` requires `fullScan: true` with no indexed constraint.',
    );
  }
}

/** core's `ttlRange` semantics, including the `null`-TTL special case. */
function matchesTtl(ttlMs: number | null, range?: QueryOptions['ttlRange']): boolean {
  if (range === undefined) return true;
  if (ttlMs === null) return range.max === undefined;
  if (range.min !== undefined && ttlMs < range.min) return false;
  if (range.max !== undefined && ttlMs > range.max) return false;
  return true;
}

/** core's tag semantics: exact membership, the three lists ANDed with the rest. */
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

/**
 * A `BlazeCache`-compatible view of one request's snapshot records.
 *
 * The cast in `setBlazeKitContext` is the only place this type meets the real interface:
 * `BlazeCache` is a nominal class, so structural assignability never holds — exactly the
 * situation `@blaze-cache/next`'s `SnapshotWindow` resolves the same way.
 */
export class BlazeKitServerCache<V = any> {
  readonly #rows = new Map<string, Row<V>>();
  readonly #listeners = new Set<(event: CacheEvent<V>) => void>();

  /**
   * @param snapshot — this request's `load` data: `makeSnapshotFromRecords`'s output
   *   (or its parsed JSON). Malformed or version-unsupported snapshots yield an empty
   *   cache — the same "no snapshot" degradation the shared bridge guarantees.
   */
  constructor(snapshot?: unknown) {
    this.adopt(snapshot);
  }

  /**
   * Stages another snapshot's records, insert-if-absent with `storedAt` tie-breaking —
   * the shared restore contract, restated over this instance's own rows. Idempotent, so
   * a layout's reactive `restore(data.blaze)` can fire on every flush.
   */
  adopt(snapshot: unknown): void {
    if (!isRestorableSnapshot(snapshot)) return;
    for (const raw of snapshot.records) {
      if (typeof raw?.key !== 'string' || raw.redacted === true) continue;
      const storedAt = raw.storedAt ?? snapshot.capturedAt ?? 0;
      const existing = this.#rows.get(raw.key);
      if (existing !== undefined) {
        // Live data (a write) always beats a rendered snapshot…
        if (!existing.staged) continue;
        // …and of two snapshots, the newer staged record wins.
        if (storedAt <= existing.storedAt) continue;
      }
      this.#rows.set(raw.key, {
        key: raw.key,
        value: raw.value as V,
        tags: raw.tags === undefined ? [] : [...raw.tags],
        ttlMs: raw.ttlMs ?? null,
        storedAt,
        staged: true,
        size: raw.size,
      });
    }
  }

  // ------------------------------------------------------------------- reads

  has(key: string): boolean {
    return this.#rows.has(key);
  }

  peek(key: string): V | undefined {
    return this.#rows.get(key)?.value;
  }

  keys(): IterableIterator<string> {
    return this.#rows.keys();
  }

  keysWithTag(tag: string): string[] {
    return [...this.#rows.values()].filter((row) => row.tags.includes(tag)).map((row) => row.key);
  }

  tagsOf(key: string): string[] {
    return this.#rows.get(key)?.tags ?? [];
  }

  // ------------------------------------------------------------------- query

  /**
   * An in-memory scan of this request's rows with core's filter contract: ascending key
   * order, last-key cursor, exact tags, `ttlRange`, `where` under `fullScan`, and the
   * `includeValues` caps. No `indexes` distinction exists here — every row is already in
   * memory — but the filters core *rejects* are rejected the same way, so a misconfigured
   * filter surfaces as the same setup error on both sides of the boundary.
   */
  query<V2 = V>(filter: QueryOptions): QueryResult<V2> {
    assertLimit(filter);
    assertWhere(filter);
    if (filter.includeValues === true) {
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

    const allow = filter.keys === undefined ? null : new Set(filter.keys);
    const matches = [...this.#rows.values()]
      .filter(
        (row) =>
          (filter.prefix === undefined || row.key.startsWith(filter.prefix)) &&
          (allow === null || allow.has(row.key)) &&
          matchesTags(row.tags, filter.tags) &&
          matchesTtl(row.ttlMs, filter.ttlRange) &&
          (filter.where === undefined || filter.where(row)),
      )
      // Core's index order: ascending by key, so a last-key cursor is a stable anchor.
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const total = matches.length;
    const afterCursor =
      filter.cursor === undefined
        ? matches
        : matches.filter((row) => row.key > (filter.cursor as string));

    const page: Array<Row<V>> = [];
    let bytes = 0;
    let truncated = false;
    for (const row of afterCursor) {
      if (page.length >= filter.limit) break;
      if (filter.maxEntries !== undefined && page.length >= filter.maxEntries) {
        truncated = true;
        break;
      }
      if (
        filter.maxValueBytes !== undefined &&
        page.length > 0 &&
        bytes + (row.size ?? 0) > filter.maxValueBytes
      ) {
        truncated = true;
        break;
      }
      page.push(row);
      bytes += row.size ?? 0;
    }
    // Rows beyond the page exist either way; the cursor (not `truncated`) says so.
    const more = afterCursor.length > page.length;

    const items = page.map((row) => {
      const summary = {
        key: row.key,
        ttlMs: row.ttlMs,
        tags: row.tags,
        ...(row.size === undefined ? {} : { size: row.size }),
      };
      return filter.includeValues === true ? { ...summary, value: row.value } : summary;
    });

    return {
      items: items as QueryResult<V2>['items'][number][],
      nextCursor: more ? (page[page.length - 1]?.key ?? null) : null,
      ...(filter.withTotal === true ? { total } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /** The async twin the tiered path calls — a snapshot is already fully materialised. */
  queryAsync<V2 = V>(filter: QueryOptions): Promise<QueryResult<V2>> {
    try {
      return Promise.resolve(this.query<V2>(filter));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // ------------------------------------------------------------------- writes

  /**
   * A local write for this render: the row updates and this instance's views are told,
   * exactly like the real cache — but nothing persists and nothing broadcasts, because
   * during SSR there is nowhere for it to go.
   */
  set(key: string, value: V, options?: SetOptions): void {
    this.#rows.set(key, {
      key,
      value,
      tags: options?.tags === undefined ? [] : [...options.tags],
      ttlMs: options?.ttlMs !== undefined && options.ttlMs > 0 ? options.ttlMs : null,
      storedAt: Date.now(),
      staged: false,
    });
    this.#emit({ type: 'set', key });
  }

  delete(key: string): void {
    if (this.#rows.delete(key)) this.#emit({ type: 'delete', key });
  }

  clear(): void {
    this.#rows.clear();
    this.#emit({ type: 'clear' });
  }

  invalidateTags(tags: readonly string[]): void {
    const wanted = new Set(tags);
    const keys: string[] = [];
    for (const [key, row] of this.#rows) {
      if (row.tags.some((tag) => wanted.has(tag))) keys.push(key);
    }
    if (keys.length === 0) return;
    for (const key of keys) this.#rows.delete(key);
    this.#emit({ type: 'invalidate', keys, tags: [...tags] });
  }

  /** The wildcard subscription the multiplexer attaches; the caller owns the detach. */
  on(listener: (event: CacheEvent<V>) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: CacheEvent<V>): void {
    for (const listener of [...this.#listeners]) listener(event);
  }
}
