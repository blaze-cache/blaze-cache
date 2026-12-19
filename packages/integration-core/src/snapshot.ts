/**
 * The snapshot bridge — `@blaze-cache/integration-core/snapshot`.
 *
 * ## Server-safe by construction
 *
 * This module is the **only** part of integration-core a server may import. Its runtime
 * imports are `@blaze-cache/core/shared` (frozen in 0.5.0-beta.1, deliberately free of
 * wasm/IndexedDB/DOM) and nothing else: everything it needs from a cache arrives through
 * `import type`, which the build erases. `@blaze-cache/core`'s root and `/wasm` entries are
 * never reached, so a Next/Nuxt server bundle contains no wasm at all.
 *
 * ## The flow
 *
 * ```text
 * server (no cache)                          client (has a cache)
 * makeSnapshotFromRecords(records, opts)  →  restoreSnapshot(cache, snapshot)
 *        plain records in                        overlay beside the cache
 *                                                 ↓
 *                                              readRestored() / readThrough()
 * ```
 *
 * The server never constructs a cache: it passes plain records. The client never writes
 * them through `set()` — see below.
 *
 * ## Restores are not writes
 *
 * `restoreSnapshot` stages records into an overlay held **beside** the cache, keyed by the
 * cache instance, rather than calling `cache.set()`. That is not an implementation detail:
 * `set()` marks a key dirty, which schedules `persistence.save()` and — with `multiTab` on —
 * publishes the value to every other tab. A value the server rendered must do neither, and
 * the roadmap forbids both explicitly.
 *
 * The overlay also makes "newer IndexedDB wins" automatic: a record is staged only when the
 * cache does **not** already hold the key, so anything hydration or a write put there first
 * survives untouched. Insert-if-absent, non-persisting, non-broadcasting.
 *
 * Records are passed explicitly on every call — there is no module-level record store to
 * leak between requests. The overlay is keyed by the cache, so it lives exactly as long as
 * that cache and is invisible to every other one.
 *
 * @packageDocumentation
 */

import { REDACT_KEY_PATTERNS, isRedactedKey } from '@blaze-cache/core/shared';
import type { BlazeCache } from '@blaze-cache/core';
import {
  dropOverlay,
  ensureOverlay,
  evictWhere,
  overlayOf,
  stagedRecord,
  syncListener,
} from './overlay.js';
import type { SnapshotRecord } from './overlay.js';

export type { SnapshotRecord };

/** The snapshot schema this build writes and is the only one it will read. */
export const SNAPSHOT_VERSION = 1;

/** Records captured per snapshot unless the caller lowers it. */
export const DEFAULT_SNAPSHOT_LIMIT = 1000;

/** Byte budget for captured values — `includeValues` requires both caps to be explicit. */
export const DEFAULT_SNAPSHOT_MAX_VALUE_BYTES = 8 * 1024 * 1024;

/** One record as a caller supplies it: the server has no cache, only plain data. */
export interface SnapshotInput {
  key: string;
  value: unknown;
  tags?: readonly string[];
  /** TTL left **at write time** (`null` = never expires), exactly as core persists it. */
  ttlMs?: number | null;
  /** `Date.now()` when the record was written. Used to break restore ties. */
  storedAt?: number;
  size?: number;
}

/** A versioned, JSON-serializable capture of cache records. */
export interface Snapshot {
  version: number;
  /** `Date.now()` when the snapshot was taken. */
  capturedAt: number;
  records: SnapshotRecord[];
}

/** Options for {@link makeSnapshotFromRecords} and {@link makeSnapshot}. */
export interface SnapshotOptions {
  /**
   * Schema version to write. Defaults to {@link SNAPSHOT_VERSION}.
   *
   * Setting anything else deliberately produces a snapshot this build will **refuse** to
   * read — which is exactly how the version-skew behaviour is exercised.
   */
  version?: number;
  /** Extra deny patterns, applied on top of `REDACT_KEY_PATTERNS` from `core/shared`. */
  deny?: readonly RegExp[];
  /**
   * Keys that override a deny match — the "unless allow-listed" half of the policy.
   * A string matches exactly; a RegExp matches the whole key.
   *
   * An entry such as `/.+/` matches every key and therefore turns redaction off entirely —
   * an explicit, greppable decision, not a default.
   */
  allow?: readonly (string | RegExp)[];
  /**
   * What to do with a sensitive record.
   *
   * `'drop'` (default) omits it — a redacted record that still carried its key would leak
   * the fact that a secret exists. `'mask'` keeps the row with `value: null` and
   * `redacted: true`, which `restoreSnapshot` refuses to stage.
   */
  redaction?: 'drop' | 'mask';
  /** Hard cap on records kept. */
  limit?: number;
  /**
   * Restrict a capture to these keys instead of the whole cache.
   *
   * Also switches {@link makeSnapshot} to the `keys` query option, which needs no
   * `indexes: true` — the one path that works on a minimal cache.
   */
  keys?: readonly string[];
  /** Per-value byte budget for the capture query. Defaults to {@link DEFAULT_SNAPSHOT_MAX_VALUE_BYTES}. */
  maxValueBytes?: number;
  /** Timestamp for `capturedAt` and for records that omit `storedAt`. Defaults to now. */
  capturedAt?: number;
}

/** The result of a restore. `reason: null` means at least the attempt was well-formed. */
export interface RestoreResult {
  /** Records staged into the overlay. */
  restored: number;
  /** Records the cache already held (newer data won) or the overlay held more recently. */
  skipped: number;
  /** `null` on success; otherwise why nothing (or less) was staged. */
  reason: 'unsupported-version' | 'malformed' | null;
}

// ------------------------------------------------------------------ redaction

function isAllowed(key: string, allow: readonly (string | RegExp)[] | undefined): boolean {
  if (allow === undefined) return false;
  for (const entry of allow) {
    if (typeof entry === 'string') {
      if (entry === key) return true;
      continue;
    }
    try {
      entry.lastIndex = 0; // a stateful /g pattern must not alternate between calls
      if (entry.test(key)) return true;
    } catch {
      // An unevaluable pattern must never widen the allow-list.
    }
  }
  return false;
}

/** Deny-by-default: a key matching a deny pattern is dropped unless explicitly allowed. */
function isSensitive(key: string, options: SnapshotOptions): boolean {
  const patterns =
    options.deny === undefined ? REDACT_KEY_PATTERNS : [...REDACT_KEY_PATTERNS, ...options.deny];
  if (!isRedactedKey(key, patterns)) return false;
  return !isAllowed(key, options.allow);
}

// --------------------------------------------------------------- construction

function normalize(record: SnapshotInput, fallbackStoredAt: number): SnapshotRecord | undefined {
  if (record === null || typeof record !== 'object') return undefined;

  const key = (record as { key?: unknown }).key;
  if (typeof key !== 'string' || key.length === 0) return undefined;

  const tags = (record as { tags?: unknown }).tags ?? [];
  if (!Array.isArray(tags)) return undefined;
  for (const tag of tags) if (typeof tag !== 'string') return undefined;

  const ttlMs = (record as { ttlMs?: unknown }).ttlMs ?? null;
  if (ttlMs !== null && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs))) return undefined;

  const storedAt = (record as { storedAt?: unknown }).storedAt ?? fallbackStoredAt;
  if (typeof storedAt !== 'number' || !Number.isFinite(storedAt)) return undefined;

  const out: SnapshotRecord = {
    key,
    value: (record as { value?: unknown }).value,
    tags: [...(tags as string[])],
    ttlMs,
    storedAt,
  };

  const size = (record as { size?: unknown }).size;
  if (size !== undefined) {
    if (typeof size !== 'number' || !Number.isFinite(size)) return undefined;
    out.size = size;
  }
  // Carried through so `restoreSnapshot` can refuse a masked record instead of staging a
  // row whose value was deliberately dropped.
  if ((record as { redacted?: unknown }).redacted === true) out.redacted = true;
  return out;
}

/**
 * Builds a snapshot from **plain records** — the server-side entry point.
 *
 * No cache, no wasm, no storage: whatever the server already has (a database read, a
 * request-scoped fetch, a props tree) goes in as data and comes out as a snapshot.
 *
 * @example
 * ```ts
 * const snapshot = makeSnapshotFromRecords(
 *   rows.map((row) => ({ key: resolveKey(['next', 'route', row.slug]), value: row, tags: ['next:route'] })),
 *   { limit: 500 },
 * );
 * return `<script type="application/json" id="blaze-cache">${stringifySnapshot(snapshot)}</script>`;
 * ```
 *
 * Malformed records are skipped and reported once; sensitive keys are dropped (or masked)
 * unless allow-listed. Unknown versions are written as-is so a reader can refuse them.
 */
export function makeSnapshotFromRecords(
  records: readonly SnapshotInput[],
  options: SnapshotOptions = {},
): Snapshot {
  if (!Array.isArray(records)) {
    throw new TypeError('[blaze-cache] makeSnapshotFromRecords() expects an array of records.');
  }

  const capturedAt = options.capturedAt ?? Date.now();
  const limit = options.limit ?? DEFAULT_SNAPSHOT_LIMIT;
  const out: SnapshotRecord[] = [];
  let malformed = 0;
  let redacted = 0;
  let truncated = 0;

  for (const record of records) {
    if (out.length >= limit) {
      truncated += 1;
      continue;
    }
    const normalized = normalize(record, capturedAt);
    if (normalized === undefined) {
      malformed += 1;
      continue;
    }
    if (isSensitive(normalized.key, options)) {
      redacted += 1;
      if (options.redaction === 'mask') {
        out.push({ ...normalized, value: null, redacted: true });
      }
      continue;
    }
    out.push(normalized);
  }

  // Redaction is expected and silent; losing records to a bad shape or a cap is not.
  if (malformed > 0 || truncated > 0) {
    console.warn(
      `[blaze-cache] makeSnapshotFromRecords: skipped ${malformed} malformed record(s) and ` +
        `${truncated} beyond the limit of ${limit}.`,
    );
  }
  void redacted;

  return {
    version: options.version ?? SNAPSHOT_VERSION,
    capturedAt,
    records: out,
  };
}

/** One row of a `query({ includeValues: true })` page, narrowed to what a record needs. */
type QueriedRow = {
  key: string;
  ttlMs: number | null;
  tags: string[];
  size?: number;
  value?: unknown;
};

function rowToInput(row: QueriedRow): SnapshotInput {
  return {
    key: row.key,
    value: row.value,
    tags: row.tags,
    ttlMs: row.ttlMs,
    storedAt: Date.now(),
    ...(row.size === undefined ? {} : { size: row.size }),
  };
}

/**
 * Captures a **live client cache** into a snapshot.
 *
 * Reads values through the `keys` allow-list option when one is given, and a bounded
 * `fullScan` otherwise, so it works whether or not `indexes: true` was set. A cache that
 * cannot answer a query at all (a minimal adapter) falls back to a bounded `keys()` read
 * plus `peek()` of the allowed keys.
 *
 * Restored-but-not-yet-live overlay records are included, so the capture matches what the
 * app can actually read.
 *
 * In tiered mode only the in-memory working set is reachable synchronously; for a complete
 * capture build the snapshot from explicit records on the server instead.
 */
export function makeSnapshot<V>(cache: BlazeCache<V>, options: SnapshotOptions = {}): Snapshot {
  const limit = options.limit ?? DEFAULT_SNAPSHOT_LIMIT;
  const maxEntries = limit;
  const maxValueBytes = options.maxValueBytes ?? DEFAULT_SNAPSHOT_MAX_VALUE_BYTES;

  const inputs: SnapshotInput[] = [];
  try {
    const page = options.keys
      ? cache.query({
          keys: options.keys,
          includeValues: true,
          limit,
          maxEntries,
          maxValueBytes,
        })
      : cache.query({ fullScan: true, includeValues: true, limit, maxEntries, maxValueBytes });
    for (const row of page.items as QueriedRow[]) inputs.push(rowToInput(row));
  } catch {
    // No query support (or an allow-list on a cache without indexes): bounded key read.
    const keys = (options.keys ?? cache.keys()).slice(0, limit);
    for (const key of keys) {
      if (!cache.has(key)) continue;
      const entry = cache.entry(key);
      if (entry === undefined) continue;
      inputs.push({
        key,
        value: entry.value,
        tags: entry.tags,
        ttlMs: entry.ttlMs,
        storedAt: Date.now(),
      });
    }
  }

  // The overlay holds records the cache has not admitted yet; they are readable, so a
  // truthful capture includes them. Live data wins on any collision.
  const overlay = overlayOf(cache);
  if (overlay !== undefined) {
    const seen = new Set(inputs.map((input) => input.key));
    for (const record of overlay.records.values()) {
      if (seen.has(record.key) || record.redacted === true) continue;
      inputs.push(record);
    }
  }

  return makeSnapshotFromRecords(inputs, options);
}

// ------------------------------------------------------------------- restore

function isSnapshot(value: unknown): value is Snapshot {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; records?: unknown };
  return (
    typeof candidate.version === 'number' &&
    Number.isFinite(candidate.version) &&
    Array.isArray(candidate.records)
  );
}

/**
 * Stages a snapshot beside `cache` so reads can fall back to it.
 *
 * Insert-if-absent: a key the cache already holds is skipped, which is what makes newer
 * IndexedDB data win without comparing clocks. Never `persistence.save`, never a multi-tab
 * publish — nothing here reaches the cache's write path at all.
 *
 * While records are staged the overlay also listens for removals, so a later `delete`,
 * `invalidateTags`, eviction or `clear` drops the staged copy instead of letting a read
 * resurrect it (see the `overlay` module). The listener detaches with {@link clearRestored}
 * or as soon as the last staged record goes.
 *
 * An unknown schema version degrades to **no snapshot**: `reason: 'unsupported-version'`,
 * zero records staged, no throw. A reader written for v1 silently ignores a v2 payload
 * instead of crashing a hydration pass.
 *
 * @example
 * ```ts
 * const { restored, reason } = restoreSnapshot(cache, JSON.parse(payload));
 * if (reason === 'unsupported-version') startEmpty();
 * ```
 */
export function restoreSnapshot<V>(cache: BlazeCache<V>, snapshot: unknown): RestoreResult {
  if (!isSnapshot(snapshot)) {
    return { restored: 0, skipped: 0, reason: 'malformed' };
  }
  if (snapshot.version !== SNAPSHOT_VERSION) {
    return { restored: 0, skipped: 0, reason: 'unsupported-version' };
  }

  const overlay = ensureOverlay(cache);

  let restored = 0;
  let skipped = 0;
  for (const raw of snapshot.records) {
    const record = normalize(raw as SnapshotInput, snapshot.capturedAt);
    if (record === undefined || record.redacted === true) {
      skipped += 1;
      continue;
    }
    // Insert-if-absent: live data (hydration, a write) always beats a rendered snapshot.
    if (cache.has(record.key)) {
      skipped += 1;
      continue;
    }
    const staged = overlay.records.get(record.key);
    if (staged !== undefined && staged.storedAt > record.storedAt) {
      skipped += 1;
      continue;
    }
    overlay.records.set(record.key, record);
    restored += 1;
  }

  syncListener(cache, overlay);
  return { restored, skipped, reason: null };
}

/**
 * The value the **server** rendered for `key`, or `undefined`.
 *
 * Overlay only — the live cache is never consulted. That is precisely what a
 * `getServerSnapshot` needs: it must return what the server saw, not whatever IndexedDB
 * managed to hydrate first, or the client's first pass will not match the server's HTML.
 *
 * Prefer {@link readThrough} for anything the app actually renders after hydration.
 */
export function readRestored<V>(cache: BlazeCache<V>, key: string): V | undefined {
  if (cache.has(key)) return undefined;
  return stagedRecord(cache, key)?.value as V | undefined;
}

/**
 * The value the app should render for `key`: the cache first, the restored overlay second.
 *
 * `undefined` only when neither has it. Use this for post-hydration reads and for a
 * `getSnapshot` that must agree with the server's first pass on a cold cache.
 */
export function readThrough<V>(cache: BlazeCache<V>, key: string): V | undefined {
  if (cache.has(key)) return cache.peek(key);
  return stagedRecord(cache, key)?.value as V | undefined;
}

/** The keys currently staged beside `cache`, in insertion order. */
export function restoredKeys(cache: object): string[] {
  const overlay = overlayOf(cache);
  return overlay === undefined ? [] : [...overlay.records.keys()];
}

/** A copy of the records staged beside `cache` — for diagnostics and round-trip tests. */
export function restoredRecords(cache: object): SnapshotRecord[] {
  const overlay = overlayOf(cache);
  return overlay === undefined
    ? []
    : [...overlay.records.values()].map((record) => ({ ...record }));
}

/**
 * The staged record for `key` **with its metadata** — tags, TTL, size — or `undefined`
 * when nothing readable is staged: absent, redacted, or expired.
 *
 * {@link readRestored} answers "what value does the server see"; this answers the wider
 * question a query or a tag mirror asks. It applies the same single gate as every other
 * reader (the `overlay` module's `stagedRecord`), so no path can disagree about whether a
 * staged record exists.
 */
export function restoredRecord(cache: object, key: string): SnapshotRecord | undefined {
  return stagedRecord(cache, key);
}

/**
 * Whether a record is staged beside `cache` — the overlay's own `has`.
 *
 * Distinct from `cache.has`: it answers only about the overlay, which is what a caller
 * that stages records itself needs (a read may return `undefined` for a staged record
 * whose value simply *is* `undefined`).
 */
export function hasRestored(cache: object, key: string): boolean {
  return overlayOf(cache)?.records.has(key) ?? false;
}

/**
 * Stages one record beside `cache`, replacing whatever was staged for that key.
 *
 * The write-side counterpart of {@link evictRestored}: it puts a value on the render path
 * **without touching the cache** — no `set`, no persistence, no multi-tab publish. Reads
 * still prefer live data (`readThrough`, `readRestored`), so a key the cache already holds
 * reads unchanged; the record becomes the fallback the moment the cache does not have it.
 *
 * A binding whose cache does not exist yet — a provider's snapshot window — uses this to
 * make a write visible immediately, then replays the write itself once the real cache is
 * built.
 *
 * @returns `false` when the record was malformed or redacted; nothing is staged then.
 */
export function stageRestored(cache: object, record: SnapshotInput): boolean {
  const normalized = normalize(record, Date.now());
  if (normalized === undefined || normalized.redacted === true) return false;

  const overlay = ensureOverlay(cache);
  overlay.records.set(normalized.key, normalized);
  syncListener(cache, overlay);
  return true;
}

/**
 * Drops the staged records for `keys`, returning how many went.
 *
 * Removals the cache **announces** (`delete`, `invalidateTags`, `prune`, `clear`, …) are
 * already evicted for you by the listener {@link restoreSnapshot} attaches. This is for
 * the ones it cannot hear: core's `delete` emits nothing when the key was never resident,
 * and `invalidateTags` emits only when it removed something — yet both must be able to
 * drop a staged record, or a snapshot-only key would be undeletable.
 *
 * Evicts the overlay only: the live cache and stored data are untouched.
 *
 * @example
 * ```ts
 * cache.delete(key);              // may be a no-op on the cache (the key was staged only)
 * evictRestored(cache, [key]);    // …but never a no-op on the render path
 * ```
 */
export function evictRestored(cache: object, keys: Iterable<string>): number {
  const wanted = keys instanceof Set ? keys : new Set(keys);
  return evictWhere(cache, (record) => wanted.has(record.key));
}

/**
 * Drops the staged records carrying any of `tags`, returning how many went.
 *
 * The tag-matching half of {@link evictRestored}, for replaying an `invalidateTags` that
 * the cache had nothing to remove: staged records carry their tags, so the overlay can be
 * purged by the same tags the call named.
 */
export function evictRestoredByTags(cache: object, tags: readonly string[]): number {
  if (tags.length === 0) return 0;
  const wanted = new Set(tags);
  return evictWhere(cache, (record) => record.tags.some((tag) => wanted.has(tag)));
}

/**
 * Drops every staged record for `cache`.
 *
 * The overlay is not the cache, so this does not touch stored data — it only forgets what
 * a previous `restoreSnapshot` staged, and detaches the removal listener with it.
 */
export function clearRestored(cache: object): void {
  dropOverlay(cache);
}

// --------------------------------------------------------------- serialization

/**
 * JSON for a snapshot, safe to inline in an HTML document.
 *
 * `JSON.stringify` escapes quotes and control characters but **not** `<`, so a value
 * containing `</script>` would end the tag early and everything after it would parse as
 * markup. The three sequences that matter to the HTML parser are escaped after
 * stringifying — `</` and `<!--` (which put the tokenizer into an escaped state where
 * `</script` closes the tag) plus U+2028/U+2029, which are legal JSON but illegal in
 * pre-ES2019 JavaScript literals.
 *
 * All four escapes are valid JSON, so {@link parseSnapshot} reads the result back
 * unchanged.
 */
export function stringifySnapshot(snapshot: Snapshot, options: { indent?: number } = {}): string {
  const json = JSON.stringify(snapshot, null, options.indent ?? 0);
  return json
    .replace(/<\//g, '\\u003c/')
    .replace(/<!--/g, '\\u003c!--')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * A `<script type="application/json">` tag carrying the snapshot.
 *
 * `application/json`, never inline JS: the browser will not execute it, so a payload that
 * somehow contained code is inert. Embed with an id, then read it back with
 * {@link parseSnapshot}.
 *
 * @example
 * ```ts
 * embedSnapshot(snapshot);                 // id="blaze-cache-snapshot"
 * embedSnapshot(snapshot, { id: 'payload' });
 * ```
 */
export function embedSnapshot(
  snapshot: Snapshot,
  options: { id?: string; indent?: number } = {},
): string {
  const id = options.id ?? 'blaze-cache-snapshot';
  if (typeof id !== 'string' || id.length === 0 || /["<&]/.test(id)) {
    throw new TypeError(
      '[blaze-cache] embedSnapshot() id must be a non-empty string without ", < or &.',
    );
  }
  return `<script type="application/json" id="${id}">${stringifySnapshot(snapshot, options)}</script>`;
}

/**
 * Parses a snapshot back out of JSON.
 *
 * **Any** unknown schema version — older, newer, or never-seen — returns `null`, which is
 * "no snapshot". A reader must be able to start empty rather than guess at a shape it does
 * not understand; malformed JSON does the same.
 */
export function parseSnapshot(json: string): Snapshot | null {
  if (typeof json !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isSnapshot(parsed)) return null;
  if (parsed.version !== SNAPSHOT_VERSION) return null;
  return parsed;
}
