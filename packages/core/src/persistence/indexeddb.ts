import { estimateValueBytes } from '../query.js';
import type {
  CachePersistence,
  IndexedDbOptions,
  PersistedRecord,
  PersistenceWriteOps,
  ScanFilter,
  ScanPage,
  ScanPageOptions,
  ScanRow,
} from './types.js';

const DEFAULT_DATABASE = 'blaze-cache';
const DEFAULT_STORE = 'entries';
const DEFAULT_NAMESPACE = 'default';

/**
 * On-disk database version, requested whenever an existing database is found behind it.
 *
 * * **v1 → v2** added the `tags` (multiEntry) and `expiresAt` indexes, moved payloads out
 *   of the metadata rows into a companion `values` store, and stamped `expiresAt` on every
 *   row — see {@link ensureSchema} and `rewriteRows`, which run inside the upgrade's own
 *   versionchange transaction so a half-migrated database never becomes visible.
 *
 * Opening is deliberately *unversioned first*: a database written by a **newer** package
 * (v3+) must keep opening (an explicit lower version would throw `VersionError`), so the
 * upgrade only happens after an unversioned open reports a version below this one — and
 * only ever by requesting a strictly higher version.
 */
const DB_VERSION = 2;

/**
 * Schema version stamped on every row this package writes.
 *
 * v0 is *unversioned* — the rows releases before this stamp produced (they carry no `v`
 * field at all) and they are migrated forward by {@link MIGRATIONS}. v1 rows carry an
 * inline `value`; since v2 the payload lives in the `values` store and the metadata row
 * holds only `expiresAt`/`size` beside the original fields.
 *
 * A future change to the record shape bumps this number and adds a migration step; a
 * change no step can bridge makes `load()` reset the namespace instead of hydrating
 * nonsense.
 *
 * Rows stamped **higher** than this (written by a newer package, e.g. after a downgrade)
 * are never guessed at: the namespace is reset, which is safe precisely because a cache
 * is disposable — revalidation repopulates it. The eager upgrade in `onupgradeneeded`
 * likewise leaves such rows alone so this reset still sees them.
 */
const SCHEMA_VERSION = 2;

/**
 * Steps from one schema version to the next: `MIGRATIONS[n]` upgrades a row from `n` to
 * `n + 1`. Returning `null` marks the row unusable (it is skipped like a corrupt one).
 *
 * These steps are a **pure row → row | null mapper** — they cannot write to the `values`
 * store, so relocating a payload is not their job. The upgrade transaction does that
 * eagerly for every row it can see; the `1:` step is the safety net for a v1 row that
 * somehow reaches `load()` anyway (it stamps `expiresAt` and the v2 mark, and the row
 * keeps its inline `value`, which `load()` prefers over the join).
 */
const MIGRATIONS: Record<number, (row: Record<string, unknown>) => Record<string, unknown> | null> =
  {
    0: (row) => ({ ...row, v: 1 }),
    1: (row) => ({
      ...row,
      expiresAt: expiresAtOf(row),
      size: typeof row.size === 'number' ? row.size : estimateValueBytes(row.value),
      v: SCHEMA_VERSION,
    }),
  };

/**
 * The `entries`-store row since schema v2: everything *but* the payload.
 *
 * A metadata scan reads only this shape — no structured clone of a value can happen
 * because the value simply is not here. The payload's `ref` is implicit: the `values`
 * store is keyed by the very same composite `id` (`ns + '\0' + encodeIdKey(key)`), so no
 * extra pointer is stored. `size` is a best-effort byte estimate taken at write time
 * (`estimateValueBytes`) — a hint for quota/UI maths, never an authoritative measurement.
 */
type StoredMetadata = Omit<PersistedRecord, 'value'> & {
  id: string;
  ns: string;
  v: number;
  /** Absolute deadline in ms, or `null` = never expires (not an indexable key, so absent from the `expiresAt` index). */
  expiresAt: number | null;
  size: number;
};

/**
 * One `values`-store row: a payload plus just enough to find its way back.
 *
 * Keyed by the **same composite primary key** as the metadata row — never by the bare
 * cache key, because the store is shared by every namespace in the database and a bare
 * key would collide across caches. The `ns` field (with its index) mirrors the entries
 * store so `clear()` can wipe one namespace's payloads without touching another's.
 */
interface StoredValue {
  id: string;
  ns: string;
  key: string;
  value: unknown;
}

/**
 * IndexedDB-backed persistence.
 *
 * One database holds one metadata object store (plus its companion `values` store);
 * records from different caches are separated by a `namespace` field with its own index,
 * so several `BlazeCache` instances can share a database without stepping on each other.
 * A {@link IndexedDbOptions.generation} is folded into that namespace
 * (`namespace\0generation`), which is what keeps one account's rows — including writes
 * still in flight when the account switched — invisible to the next.
 *
 * ```ts
 * const cache = await createCache({
 *   persistence: { namespace: 'app', generation: 'user-42', debounceMs: 50 },
 * });
 * ```
 *
 * Hardening properties:
 *
 * * **One connection** — every operation reuses the promise of the single open; a
 *   `versionchange` from another tab closes it and the next operation reopens.
 * * **Corrupt rows cost one row each** — `load()` skips anything that is not a usable
 *   record instead of failing the whole restore.
 * * **Schema-stamped rows** — a newer schema resets the namespace (safe reset); older
 *   rows are migrated or skipped (see {@link SCHEMA_VERSION}). Schema upgrades run
 *   eagerly in `onupgradeneeded` and abort rather than commit a half-migrated set.
 * * **Out-of-line values** — payloads live in a second store (schema v2), so metadata
 *   reads (`keys`, {@link CachePersistence.scan}, reconciliation) never clone a value.
 * * **Batched writes** — {@link CachePersistence.write} applies a whole flush in one
 *   transaction spanning both stores.
 *
 * Failures reject with a normal `Error` — `BlazeCache.create` catches them, warns, and keeps
 * running memory-only (private browsing modes routinely block IndexedDB).
 */
export function indexedDbPersistence(options: IndexedDbOptions = {}): CachePersistence {
  const database = options.database ?? DEFAULT_DATABASE;
  const store = options.store ?? DEFAULT_STORE;
  // The companion store is named `values` for the default entries store (the documented
  // schema); a custom store — or one literally called `values` — gets a derived name so
  // two entry stores in one database never share a payload pool.
  const valuesStore = store === 'values' ? 'values-payloads' : 'values';
  const baseNamespace = options.namespace ?? DEFAULT_NAMESPACE;
  let generation = options.generation ?? '';

  // `\0` is the separator of the composite key and of the generation fold — a namespace
  // containing one would make the isolation unparseable, so it fails loudly instead.
  if (typeof baseNamespace !== 'string' || baseNamespace.includes('\0')) {
    throw new RangeError(
      '[blaze-cache] persistence.namespace must be a string without a NUL character ("\\0").',
    );
  }
  if (typeof generation !== 'string' || generation.includes('\0')) {
    throw new RangeError(
      '[blaze-cache] persistence.generation must be a string without a NUL character ("\\0").',
    );
  }

  /**
   * The bucket every operation must use — the namespace, folded with the generation
   * when one is active. Every public method snapshots this **at entry**, so an
   * operation racing a {@link rotate} still completes inside the bucket it started in
   * and can never leak into the new generation.
   */
  let namespace = fold(baseNamespace, generation);

  /**
   * A NUL inside a record key would make the composite primary key ambiguous: the folded
   * bucket already contains one, so `"app\0alice" + "k"` and `"app" + "alice\0k"` would
   * otherwise land on the same id and silently overwrite each other. Doubling NULs in the
   * key makes the encoding injective (odd runs can only be the boundary) and leaves keys
   * without NUL — every existing row — byte-for-byte unchanged.
   */
  const encodeIdKey = (key: string): string => key.replace(/\0/g, '\0\0');
  const decodeIdKey = (key: string): string => key.replace(/\0\0/g, '\0');
  const idFor = (ns: string, key: string): string => `${ns}\u0000${encodeIdKey(key)}`;

  // ------------------------------------------------------------------ opening

  /**
   * Creates whatever the schema requires, idempotently — safe to run on every
   * `onupgradeneeded`, whatever the old version. Only ever called inside the
   * versionchange transaction, so a failure aborts the upgrade and the previous schema
   * stays intact.
   */
  const ensureSchema = (db: IDBDatabase, tx: IDBTransaction): void => {
    const entries = db.objectStoreNames.contains(store)
      ? tx.objectStore(store)
      : db.createObjectStore(store, { keyPath: 'id' });
    if (!entries.indexNames.contains('ns')) {
      entries.createIndex('ns', 'ns', { unique: false });
    }
    // multiEntry: one index record per tag, which is what lets a tag query page straight
    // out of storage instead of reading every row and filtering in memory.
    if (!entries.indexNames.contains('tags')) {
      entries.createIndex('tags', 'tags', { multiEntry: true, unique: false });
    }
    // Rows that never expire carry `expiresAt: null` — not a valid IndexedDB key — so
    // they are simply absent from this index; a scan accounts for that (see `stampOf`).
    if (!entries.indexNames.contains('expiresAt')) {
      entries.createIndex('expiresAt', 'expiresAt', { unique: false });
    }
    const values = db.objectStoreNames.contains(valuesStore)
      ? tx.objectStore(valuesStore)
      : db.createObjectStore(valuesStore, { keyPath: 'id' });
    if (!values.indexNames.contains('ns')) {
      values.createIndex('ns', 'ns', { unique: false });
    }
  };

  /**
   * Eagerly migrates every existing row to {@link SCHEMA_VERSION} inside the upgrade's
   * versionchange transaction: stamp `expiresAt`, relocate an inline `value` into the
   * `values` store, stamp `v: 2`.
   *
   * The rewrite walks the store with a cursor (never `getAll`) and is **abortable**: any
   * failure calls `fail`, which marks the error and aborts the transaction, rolling back
   * every earlier rewrite — the database either migrates completely or not at all. Rows
   * are left alone when they are already current, when their stamp is *higher* than this
   * schema (the newer-schema safe reset in `load()` still needs to see them), or when
   * their shape is too foreign to touch (`id`/`ns`/`key` must be strings) — such a row
   * costs exactly itself, as ever.
   */
  const rewriteRows = (tx: IDBTransaction, fail: (error: unknown) => void): void => {
    const entries = tx.objectStore(store);
    const values = tx.objectStore(valuesStore);
    const cursorRequest = entries.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor === null) return; // done — the versionchange transaction commits
      try {
        const row: unknown = cursor.value;
        if (isRecord(row)) {
          const version = row.v === undefined ? 0 : schemaVersionOf(row.v);
          const usable =
            typeof row.id === 'string' && typeof row.ns === 'string' && typeof row.key === 'string';
          const current =
            version === SCHEMA_VERSION &&
            'expiresAt' in row &&
            row.expiresAt !== undefined &&
            !('value' in row);
          if (version !== null && version <= SCHEMA_VERSION && usable && !current) {
            const stamp = row.expiresAt;
            const expiresAt =
              typeof stamp === 'number' && Number.isFinite(stamp)
                ? stamp
                : stamp === null
                  ? null
                  : expiresAtOf(row);
            if ('value' in row) {
              const { value, ...metadata } = row;
              // `usable` checked these inline, but TypeScript cannot carry that narrowing
              // through a separate boolean — restate it for the typed StoredValue put.
              const id = row.id;
              const ns = row.ns;
              const key = row.key;
              if (typeof id === 'string' && typeof ns === 'string' && typeof key === 'string') {
                values.put({ id, ns, key, value } satisfies StoredValue);
              }
              cursor.update({
                ...metadata,
                expiresAt,
                size: typeof row.size === 'number' ? row.size : estimateValueBytes(value),
                v: SCHEMA_VERSION,
              });
            } else {
              cursor.update({
                ...row,
                expiresAt,
                size: typeof row.size === 'number' ? row.size : 0,
                v: SCHEMA_VERSION,
              });
            }
          }
        }
        cursor.continue();
      } catch (error) {
        // Thrown inside a request handler: abort explicitly, or the rows rewritten so far
        // would happily commit as a half-migrated set.
        fail(error);
      }
    };
    // A failed cursor request bubbles up and aborts the transaction on its own; we only
    // remember the original error so the open reports the cause, not an AbortError.
    cursorRequest.onerror = () =>
      fail(cursorRequest.error ?? new Error('blaze-cache: IndexedDB schema rewrite failed'));
  };

  /** One `indexedDB.open` attempt: upgrade handler, success/error/blocked wiring. */
  const requestOpen = (version?: number): Promise<IDBDatabase> =>
    new Promise<IDBDatabase>((resolve, reject) => {
      let upgradeError: unknown = null;
      const request =
        version === undefined ? indexedDB.open(database) : indexedDB.open(database, version);

      request.onupgradeneeded = () => {
        const db = request.result;
        const tx = request.transaction;
        if (tx === null) return; // impossible during an upgrade — stay defensive
        const fail = (error: unknown): void => {
          upgradeError = error;
          try {
            tx.abort();
          } catch {
            // Already finished or already aborting — nothing left to roll back.
          }
        };
        try {
          ensureSchema(db, tx);
          rewriteRows(tx, fail);
        } catch (error) {
          fail(error);
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(
          upgradeError ??
            request.error ??
            new Error(`blaze-cache: failed to open IndexedDB "${database}"`),
        );
      request.onblocked = () => {
        reject(new Error(`blaze-cache: IndexedDB "${database}" is blocked by another tab`));
      };
    });

  let opening: Promise<IDBDatabase> | null = null;

  /**
   * One open plus the bounded retries needed to land on a usable v{@link DB_VERSION}
   * schema.
   *
   * The first attempt is **unversioned** — that is what lets a database owned by a newer
   * package (v3+) still open instead of dying on `VersionError`, handing the row-level
   * newer-schema reset in `load()` the chance to do its job. Below `DB_VERSION`, or when
   * a store is missing, the connection is closed and reopened with a **strictly higher**
   * version, which fires `onupgradeneeded` (fresh databases take the same path: an
   * unversioned open creates them at v1, the retry lifts them to v2). The retry count is
   * capped so a schema that refuses to materialise fails loudly instead of looping.
   */
  const openOnce = async (version?: number, attempt = 0): Promise<IDBDatabase> => {
    const db = await requestOpen(version);
    // Another tab can bump the database version at any moment; without a handler our
    // connection would block their `versionchange` event forever. Closing here keeps
    // the world coherent: `opening` only ever promises a *usable* connection, so the
    // next `open()` re-establishes one instead of handing out this closed zombie.
    const settled = opening;
    db.onversionchange = () => {
      db.close();
      if (opening === settled) opening = null;
    };
    // A forced close (browser eviction, `deleteDatabase` racing us) must equally
    // drop the cached connection, or every later operation would write into a
    // closed zombie and fail forever.
    db.onclose = () => {
      if (opening === settled) opening = null;
    };

    const belowVersion = db.version < DB_VERSION;
    const missingStore =
      !db.objectStoreNames.contains(store) || !db.objectStoreNames.contains(valuesStore);
    if (!belowVersion && !missingStore) return db;

    if (attempt >= 2) {
      db.close();
      throw new Error(
        `blaze-cache: IndexedDB "${database}" did not reach schema version ${DB_VERSION}`,
      );
    }
    db.close();
    // Strictly upward, always: requesting the current or a lower version would throw
    // VersionError (or silently fight the newer package that owns the database).
    return openOnce(belowVersion ? DB_VERSION : db.version + 1, attempt + 1);
  };

  const open = (): Promise<IDBDatabase> => {
    if (opening) return opening;
    opening = openOnce().catch((error: unknown) => {
      opening = null;
      throw error;
    });
    return opening;
  };

  // ------------------------------------------------------------------ batches

  /**
   * Runs `body` inside one transaction over **both** stores, resolving when it commits.
   *
   * `body` receives a `fail(error)` helper for failures raised **asynchronously** — from
   * inside a request handler such as the `getAllKeys` continuation of a combined `write`.
   * Both it and a synchronous throw abort the transaction (rolling back every request
   * queued before the failure) and reject the caller with the original error; without the
   * abort an abandoned transaction would happily commit the half-applied batch. Keeping
   * the metadata and payload writes in one transaction is what makes out-of-line values
   * atomic with their rows.
   */
  const runTransaction = (
    db: IDBDatabase,
    mode: IDBTransactionMode,
    body: (entries: IDBObjectStore, values: IDBObjectStore, fail: (error: unknown) => void) => void,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const tx = db.transaction([store, valuesStore], mode);
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        try {
          tx.abort();
        } catch {
          // Already finished or already aborting — nothing to roll back.
        }
        reject(error);
      };
      try {
        body(tx.objectStore(store), tx.objectStore(valuesStore), fail);
      } catch (error) {
        fail(error);
        return;
      }
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      tx.onerror = () => {
        if (settled) return;
        settled = true;
        reject(tx.error ?? new Error('blaze-cache: IndexedDB transaction failed'));
      };
      tx.onabort = () => {
        if (settled) return;
        settled = true;
        reject(tx.error ?? new Error('blaze-cache: IndexedDB transaction aborted'));
      };
    });

  const indexKeys = (db: IDBDatabase, ns: string): Promise<IDBValidKey[]> =>
    new Promise<IDBValidKey[]>((resolve, reject) => {
      const index = db.transaction(store, 'readonly').objectStore(store).index('ns');
      const request = index.getAllKeys(ns);
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () =>
        reject(request.error ?? new Error('blaze-cache: failed to read IndexedDB'));
    });

  const readAll = (db: IDBDatabase, ns: string): Promise<unknown[]> =>
    new Promise<unknown[]>((resolve, reject) => {
      const index = db.transaction(store, 'readonly').objectStore(store).index('ns');
      const request = index.getAll(ns);
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () =>
        reject(request.error ?? new Error('blaze-cache: failed to read IndexedDB'));
    });

  /** Reads one namespace's payloads from the `values` store — hydrate only, never a scan. */
  const readValues = (db: IDBDatabase, ns: string): Promise<unknown[]> =>
    new Promise<unknown[]>((resolve, reject) => {
      const index = db.transaction(valuesStore, 'readonly').objectStore(valuesStore).index('ns');
      const request = index.getAll(ns);
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () =>
        reject(request.error ?? new Error('blaze-cache: failed to read IndexedDB'));
    });

  /** Applies one write batch — clear, then upserts, then deletes — in a single transaction. */
  const writeBatch = async (
    { clear = false, save, remove }: PersistenceWriteOps,
    bucket: string = namespace,
  ): Promise<void> => {
    if (!clear && save.length === 0 && remove.length === 0) return;
    const ns = bucket; // snapshot: a rotate mid-flight must not redirect this batch
    const db = await open();
    await runTransaction(db, 'readwrite', (entries, values, fail) => {
      const apply = (): void => {
        // Before the NUL-safe encoding, a key containing NUL was joined verbatim. Delete
        // that legacy id too when it differs, so an upgrade cannot leave an orphan row
        // that a later `remove` misses and the next hydrate resurrects. Both stores are
        // cleared of it: an orphaned payload would otherwise outlive its metadata.
        const deleteKey = (key: string): void => {
          const current = idFor(ns, key);
          entries.delete(current);
          values.delete(current);
          const legacy = `${ns}\u0000${key}`;
          if (legacy !== current) {
            entries.delete(legacy);
            values.delete(legacy);
          }
        };
        for (const record of save) {
          deleteKey(record.key);
          const id = idFor(ns, record.key);
          // Atomic pair: the payload lands in `values`, the metadata row beside it holds
          // no `value` — only the size hint — so a metadata scan can never clone it.
          values.put({ id, ns, key: record.key, value: record.value } satisfies StoredValue);
          entries.put({
            key: record.key,
            tags: record.tags,
            ttlMs: record.ttlMs,
            storedAt: record.storedAt,
            expiresAt: expiresAtOf(record),
            size:
              typeof record.size === 'number' && Number.isFinite(record.size)
                ? record.size
                : estimateValueBytes(record.value),
            id,
            ns,
            v: SCHEMA_VERSION,
          } satisfies StoredMetadata);
        }
        for (const key of remove) deleteKey(key);
      };
      if (!clear) {
        apply();
        return;
      }
      // Namespace-scoped clear inside the same transaction as the writes that follow it:
      // `objectStore.clear()` would wipe every cache sharing the store, and a second
      // transaction would split the batch's atomicity. The `values` store is wiped by
      // the same rule — its rows carry `ns` precisely so this stays possible.
      const request = entries.index('ns').getAllKeys(ns);
      request.onsuccess = () => {
        const payloadKeys = values.index('ns').getAllKeys(ns);
        payloadKeys.onsuccess = () => {
          try {
            for (const id of request.result ?? []) entries.delete(id);
            for (const id of payloadKeys.result ?? []) values.delete(id);
            apply();
          } catch (error) {
            // Thrown inside a request handler, where `runTransaction`'s own try/catch can
            // no longer see it — abort explicitly or the earlier deletes would commit.
            fail(error);
          }
        };
        payloadKeys.onerror = () =>
          fail(payloadKeys.error ?? new Error('blaze-cache: failed to read IndexedDB'));
      };
      request.onerror = () =>
        fail(request.error ?? new Error('blaze-cache: failed to read IndexedDB'));
    });
  };

  /** Empties one namespace only — one transaction. Defaults to the current bucket. */
  const clearNamespace = (bucket: string = namespace): Promise<void> =>
    writeBatch({ clear: true, save: [], remove: [] }, bucket);

  // ------------------------------------------------------------------ scan

  /**
   * The primary-key range one scan page walks: the namespace family
   * (`ns\0…`), narrowed to a prefix when given, opened after `resume` when resuming.
   *
   * `IDBKeyRange.bound(start, start + '\uffff')` is the prefix scan the composite key is
   * built for (keys without U+FFFF at the boundary — i.e. all of them — sort inside it).
   * `resume` is the cache key of the previous page's last row (the opaque `nextCursor`),
   * turned into its composite primary key here so callers never see the internal
   * `ns\0key` encoding. Returns `null` when the anchor sits past the range.
   */
  const primaryRange = (
    ns: string,
    prefix: string | undefined,
    resume: string | undefined,
  ): IDBKeyRange | null => {
    const start = prefix === undefined ? `${ns}\u0000` : `${ns}\u0000${encodeIdKey(prefix)}`;
    const end = `${start}\uffff`;
    let lower = start;
    let lowerOpen = false;
    const resumeId = resume === undefined ? undefined : idFor(ns, resume);
    if (resumeId !== undefined && resumeId >= start) {
      lower = resumeId; // exclusive: the anchor itself was the last row returned
      lowerOpen = true;
    }
    if (lower > end) return null;
    return IDBKeyRange.bound(lower, end, lowerOpen, false);
  };

  /**
   * Builds the row matcher every driver shares: namespace identity, prefix, `none`/`all`
   * tags and the `ttlRange`. (`any` needs no matcher — when it is present the driver
   * *is* the union of `tags`-index ranges, which guarantees it by construction.)
   *
   * `ttlRange` is answered from the row's stamped `expiresAt`, in **remaining**-TTL
   * terms like `QueryTtlRange`: a `min` alone keeps never-expiring rows (infinite
   * remaining), any `max` excludes them. The `expiresAt` index cannot drive this — index
   * key order is not primary-key order, so paging off it could neither resume from a
   * primary-key anchor nor see never-expiring rows (they are unindexable and absent) —
   * so the cursor walks keys and the stamp narrows. Still no `getAll()`, still no values.
   */
  const buildMatcher = (
    filter: ScanFilter,
    ns: string,
  ): ((row: Record<string, unknown>) => boolean) => {
    const prefix = filter.prefix;
    const all = nonEmptyStrings(filter.tags?.all);
    const none = nonEmptyStrings(filter.tags?.none);
    const min = filter.ttlRange?.min;
    const max = filter.ttlRange?.max;
    const hasTtl = min !== undefined || max !== undefined;
    const now = Date.now();
    return (row) => {
      if (row.ns !== ns) return false; // generation buckets and foreign rows alike
      const key = row.key;
      if (typeof key !== 'string') return false; // corrupt — costs exactly itself
      if (prefix !== undefined && !key.startsWith(prefix)) return false;
      const tags: unknown[] = Array.isArray(row.tags) ? row.tags : [];
      for (const tag of none) if (tags.includes(tag)) return false;
      for (const tag of all) if (!tags.includes(tag)) return false;
      if (hasTtl) {
        const expiresAt = stampOf(row);
        if (expiresAt === null) {
          if (max !== undefined) return false; // never expires: above any upper bound
        } else {
          const remaining = expiresAt - now;
          if (min !== undefined && remaining < min) return false;
          if (max !== undefined && remaining > max) return false;
        }
      }
      return true;
    };
  };

  /**
   * Drives one page: pick the driver that answers the *selective* constraints through
   * an index (or a key range), then filter the rest row by row until `limit` matches —
   * plus one look-ahead match, so `nextCursor`/`truncated` know whether a next page
   * exists instead of guessing.
   *
   * Every driver yields rows in ascending primary-key order, and every driver resumes by
   * primary key: the store cursor seeks past `resume` directly, the `tags`-index drivers
   * skip index entries whose primary key is at or before it (index order within one tag
   * *is* primary-key order, so nothing is skipped that should have been returned).
   */
  const collectPage = async (
    tx: IDBTransaction,
    ns: string,
    filter: ScanFilter,
    limit: number,
    resume: string | undefined,
  ): Promise<ScanPage> => {
    const entries = tx.objectStore(store);
    const matcher = buildMatcher(filter, ns);
    const anyTags = nonEmptyStrings(filter.tags?.any);
    const allTags = nonEmptyStrings(filter.tags?.all);
    const indexedDriver = anyTags.length > 0 || allTags.length > 0;
    const resumeId = resume === undefined ? undefined : idFor(ns, resume);
    const skipBefore = indexedDriver ? resumeId : undefined; // store driver seeks instead
    const rows: ScanRow[] = [];
    let lastKey = '';
    let more = false;

    const visit = (cursor: IDBCursorWithValue): boolean => {
      const primaryKey = String(cursor.primaryKey);
      if (skipBefore !== undefined && primaryKey <= skipBefore) return true;
      const row: unknown = cursor.value;
      if (!isRecord(row) || !matcher(row)) return true;
      if (rows.length === limit) {
        more = true; // the look-ahead: one match beyond the page proves a next page
        return false;
      }
      const scanRow = toScanRow(row);
      rows.push(scanRow);
      lastKey = scanRow.key;
      return true;
    };

    if (anyTags.length > 0) {
      // `any` is a union, and IndexedDB key ranges cannot express OR — so one cursor per
      // tag, k-way merged on the primary key (each stream is already key-ordered).
      await walkMerge(
        anyTags.map((tag) => entries.index('tags').openCursor(IDBKeyRange.only(tag))),
        visit,
      );
    } else if (allTags.length > 0) {
      // `all` intersects: drive from the first tag (rows carrying it, key-ordered) and
      // let the matcher confirm the rest — cheaper than n cursor streams.
      await walk(entries.index('tags').openCursor(IDBKeyRange.only(allTags[0])), visit);
    } else {
      const range = primaryRange(ns, filter.prefix, resume);
      if (range !== null) await walk(entries.openCursor(range), visit);
    }

    return { rows, nextCursor: more ? lastKey : null, truncated: more };
  };

  /**
   * Walks one cursor stream; `visit` returning `false` ends the walk (the cursor is simply
   * dropped — a read-only transaction with no pending request commits as-is).
   */
  const walk = (
    request: IDBRequest<IDBCursorWithValue | null>,
    visit: (cursor: IDBCursorWithValue) => boolean,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor === null) {
          resolve();
          return;
        }
        try {
          if (!visit(cursor)) {
            resolve();
            return;
          }
          cursor.continue(); // re-fires this same request's `onsuccess` with the next row
        } catch (error) {
          reject(error);
        }
      };
      request.onerror = () =>
        reject(request.error ?? new Error('blaze-cache: failed to read IndexedDB'));
    });

  /**
   * k-way merge over the `tags`-index cursors of an `any` filter: waits until every
   * stream exposes its head, visits the smallest primary key once (deduplicating a row
   * several tags point at), and advances only the streams sitting on that key. Because
   * every stream is primary-key-ordered within its tag, the merged output is
   * primary-key-ordered overall — which is what makes the cursor anchor lossless.
   */
  const walkMerge = (
    requests: Array<IDBRequest<IDBCursorWithValue | null>>,
    visit: (cursor: IDBCursorWithValue) => boolean,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const streams: Array<{
        request: IDBRequest<IDBCursorWithValue | null>;
        cursor: IDBCursorWithValue | null | undefined; // undefined = in flight
      }> = requests.map((request) => ({ request, cursor: undefined }));
      let stopped = false;
      const stop = (): void => {
        if (!stopped) {
          stopped = true;
          resolve();
        }
      };
      const fail = (error: unknown): void => {
        if (!stopped) {
          stopped = true;
          reject(error);
        }
      };

      const pump = (): void => {
        if (stopped) return;
        for (const stream of streams) if (stream.cursor === undefined) return; // still waiting
        let best: IDBCursorWithValue | null = null;
        for (const stream of streams) {
          const cursor = stream.cursor;
          if (
            cursor !== null &&
            cursor !== undefined &&
            (best === null || String(cursor.primaryKey) < String(best.primaryKey))
          ) {
            best = cursor;
          }
        }
        if (best === null) {
          stop(); // every stream exhausted
          return;
        }
        const bestKey = String(best.primaryKey);
        const chosen = streams.filter(
          (stream) =>
            stream.cursor !== null &&
            stream.cursor !== undefined &&
            String(stream.cursor.primaryKey) === bestKey,
        );
        let proceed: boolean;
        try {
          proceed = visit(chosen[0]!.cursor as IDBCursorWithValue);
        } catch (error) {
          fail(error);
          return;
        }
        if (!proceed) {
          stop();
          return;
        }
        for (const stream of chosen) {
          const cursor = stream.cursor as IDBCursorWithValue;
          stream.cursor = undefined;
          try {
            cursor.continue();
          } catch (error) {
            fail(error);
            return;
          }
        }
      };

      for (const stream of streams) {
        const { request } = stream;
        request.onsuccess = () => {
          stream.cursor = request.result;
          pump();
        };
        request.onerror = () =>
          fail(request.error ?? new Error('blaze-cache: failed to read IndexedDB'));
      }
    });

  const scan = async (filter: ScanFilter, options: ScanPageOptions): Promise<ScanPage> => {
    const ns = namespace; // snapshot — see `writeBatch`
    const limit = options?.limit;
    const cursor = options?.cursor;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError('[blaze-cache] scan() requires a positive integer `limit`.');
    }
    if (cursor !== undefined && typeof cursor !== 'string') {
      throw new RangeError('[blaze-cache] scan() `cursor` must be a string primary key.');
    }
    const db = await open();
    return new Promise<ScanPage>((resolve, reject) => {
      let settled = false;
      const settle = (finish: () => void): void => {
        if (!settled) {
          settled = true;
          finish();
        }
      };
      const tx = db.transaction(store, 'readonly');
      tx.onerror = () =>
        settle(() => reject(tx.error ?? new Error('blaze-cache: IndexedDB transaction failed')));
      tx.onabort = () =>
        settle(() => reject(tx.error ?? new Error('blaze-cache: IndexedDB transaction aborted')));
      // Read-only and promise-based: results are materialised before we settle, so a later
      // transaction event can no longer change the answer (it only trips the guard above).
      collectPage(tx, ns, filter, limit, cursor).then(
        (page) => settle(() => resolve(page)),
        (error) => settle(() => reject(error)),
      );
    });
  };

  // ------------------------------------------------------------------ public API

  return {
    async load(): Promise<PersistedRecord[]> {
      const ns = namespace; // snapshot — see `writeBatch`
      const db = await open();
      const rows = await readAll(db, ns);

      // --- schema gate: one namespace, one schema -----------------------------
      let newer = false;
      for (const row of rows) {
        if (isRecord(row) && typeof row.v === 'number' && row.v > SCHEMA_VERSION) {
          newer = true;
          break;
        }
      }
      if (newer) {
        // Written by a newer package than this one: no migration can bridge *forward*,
        // and hydrating a shape we do not understand is worse than starting clean.
        // A cache is disposable by design — this is the safe-reset path.
        console.warn(
          `[blaze-cache] IndexedDB namespace was written by a newer schema — resetting it.`,
        );
        // Clear the bucket this load actually read, not whichever generation happens to
        // be current now: a rotate during the awaited read must not redirect the reset.
        await clearNamespace(ns);
        return [];
      }

      // --- value join: payloads live out-of-line since schema v2 ---------------
      // Only pay for the second read when at least one row actually lacks an inline
      // `value` (rows the eager upgrade relocated); a database of legacy rows skips it.
      const needsJoin = rows.some((row) => isRecord(row) && !('value' in row));
      const valuesById = new Map<string, unknown>();
      if (needsJoin) {
        for (const entry of await readValues(db, ns)) {
          if (isRecord(entry) && typeof entry.id === 'string') {
            valuesById.set(entry.id, entry.value);
          }
        }
      }

      const records: PersistedRecord[] = [];
      let unreadable = 0;
      for (const row of rows) {
        try {
          if (!isRecord(row)) {
            // A row that is not even an object (a stray `put` from other code sharing
            // the store) costs exactly itself — never the rest of the restore.
            unreadable += 1;
            continue;
          }
          const from = row.v === undefined ? 0 : schemaVersionOf(row.v);
          if (from === null) {
            unreadable += 1;
            continue;
          }
          const source = from < SCHEMA_VERSION ? migrate(row, from) : row;
          if (source === null) {
            unreadable += 1;
            continue;
          }
          let value: unknown;
          if ('value' in source) {
            // An inline payload (a legacy row the upgrade never saw) wins — it is the
            // original write, and the join exists only to fill rows that lack one.
            value = source.value;
          } else {
            const id = source.id;
            if (typeof id !== 'string' || !valuesById.has(id)) {
              unreadable += 1; // metadata without its payload — unreadable, not half-read
              continue;
            }
            value = valuesById.get(id);
          }
          records.push({
            key: source.key as string,
            value,
            tags: (source.tags as string[] | undefined) ?? [],
            ttlMs: (source.ttlMs as number | null | undefined) ?? null,
            storedAt: (source.storedAt as number | undefined) ?? 0,
            ...(typeof source.size === 'number' ? { size: source.size } : {}),
          });
        } catch {
          unreadable += 1;
        }
      }
      if (unreadable > 0) {
        console.warn(
          `[blaze-cache] skipping ${unreadable} unreadable persisted record(s) in namespace.`,
        );
      }
      // A row written before the NUL-safe key encoding can sit beside its migrated
      // replacement under a different primary key. Collapse duplicates by cache key so a
      // hydrate never installs the same entry twice; the freshest write wins.
      const byKey = new Map<string, PersistedRecord>();
      for (const record of records) {
        const previous = byKey.get(record.key);
        if (!previous || record.storedAt >= previous.storedAt) byKey.set(record.key, record);
      }
      return [...byKey.values()];
    },

    async save(records: PersistedRecord[]): Promise<void> {
      if (records.length === 0) return;
      await writeBatch({ save: records, remove: [] });
    },

    async remove(keys: string[]): Promise<void> {
      if (keys.length === 0) return;
      await writeBatch({ save: [], remove: keys });
    },

    async clear(): Promise<void> {
      await clearNamespace();
    },

    async write(ops: PersistenceWriteOps): Promise<void> {
      await writeBatch(ops);
    },

    rotate(next: string): void {
      if (typeof next !== 'string' || next.includes('\0')) {
        throw new RangeError(
          '[blaze-cache] persistence.generation must be a string without a NUL character ("\\0").',
        );
      }
      // Switch buckets only — rows of the previous generation stay put (they are
      // invisible to the new one; `clear()` before rotating wipes them). Operations
      // already in flight keep the namespace they snapshotted, so a late write lands
      // in the old bucket rather than repopulating this one.
      generation = next;
      namespace = fold(baseNamespace, generation);
    },

    async keys(): Promise<string[]> {
      const ns = namespace; // snapshot — see `writeBatch`
      const db = await open();
      const ids = await indexKeys(db, ns);
      const prefix = `${ns}\u0000`;
      // The index hands back composite ids; strip the prefix to recover the cache keys, and
      // ignore anything that somehow lacks it rather than feeding nonsense to reconciliation.
      return ids
        .filter((id): id is string => typeof id === 'string' && id.startsWith(prefix))
        .map((id) => decodeIdKey(id.slice(prefix.length)));
    },

    scan,

    async get(key: string): Promise<PersistedRecord | undefined> {
      const ns = namespace;
      const db = await open();
      const id = idFor(ns, key);
      return new Promise<PersistedRecord | undefined>((resolve, reject) => {
        const tx = db.transaction([store, valuesStore], 'readonly');
        let meta: Record<string, unknown> | undefined;
        let value: unknown;
        let hasValue = false;
        const metaReq = tx.objectStore(store).get(id);
        metaReq.onsuccess = () => {
          const row: unknown = metaReq.result;
          if (!isRecord(row)) return;
          meta = row;
          const valReq = tx.objectStore(valuesStore).get(id);
          valReq.onsuccess = () => {
            const vrow: unknown = valReq.result;
            if (isRecord(vrow) && 'value' in vrow) {
              value = vrow.value;
              hasValue = true;
            } else if ('value' in row) {
              value = row.value;
              hasValue = true;
            }
          };
          valReq.onerror = () =>
            reject(valReq.error ?? new Error('blaze-cache: failed to read IndexedDB'));
        };
        metaReq.onerror = () =>
          reject(metaReq.error ?? new Error('blaze-cache: failed to read IndexedDB'));
        tx.oncomplete = () => {
          if (!meta) {
            resolve(undefined);
            return;
          }
          // A row stamped by a newer package is never guessed at (load() resets the
          // namespace in the same situation); this point read simply reports absence.
          if (typeof meta.v === 'number' && meta.v > SCHEMA_VERSION) {
            resolve(undefined);
            return;
          }
          if (!hasValue) {
            // Legacy inline value
            if ('value' in meta) {
              hasValue = true;
              value = meta.value;
            }
          }
          if (!hasValue) {
            resolve(undefined);
            return;
          }
          const ttlMs = typeof meta.ttlMs === 'number' ? meta.ttlMs : null;
          const storedAt = typeof meta.storedAt === 'number' ? meta.storedAt : 0;
          const tags = Array.isArray(meta.tags)
            ? (meta.tags.filter((t) => typeof t === 'string') as string[])
            : [];
          resolve({
            key,
            value,
            tags,
            ttlMs,
            storedAt,
            ...(typeof meta.size === 'number' ? { size: meta.size } : {}),
          });
        };
        tx.onerror = () =>
          reject(tx.error ?? new Error('blaze-cache: IndexedDB transaction failed'));
        tx.onabort = () =>
          reject(tx.error ?? new Error('blaze-cache: IndexedDB transaction aborted'));
      });
    },

    async close(): Promise<void> {
      if (!opening) return;
      // Closing is best-effort: a failed connection must not break disposal.
      const db = await opening.catch(() => null);
      opening = null;
      db?.close();
    },
  };
}

/** Folds a namespace and a generation into one bucket name (`namespace\0generation`). */
function fold(namespace: string, generation: string): string {
  return generation === '' ? namespace : `${namespace}\u0000${generation}`;
}

/** Narrowing a stored row to a plain object (anything else is corrupt). */
function isRecord(row: unknown): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null;
}

/**
 * The absolute deadline for the `expiresAt` field/index: `storedAt + ttlMs` when both
 * halves are real numbers, `null` otherwise.
 *
 * `null` means "never expires" — and, as a bonus of IndexedDB key rules, keeps the row
 * **out of the `expiresAt` index entirely** (`null` is not a valid key), which is what a
 * `ttlRange` upper bound wants: no sentinel value, no fake far-future date. A non-finite
 * TTL (or a corrupt stamp) degrades to the same `null` rather than to a `NaN` nobody
 * can compare against.
 */
function expiresAtOf(row: object): number | null {
  const { ttlMs, storedAt } = row as { ttlMs?: unknown; storedAt?: unknown };
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) return null;
  if (typeof storedAt !== 'number' || !Number.isFinite(storedAt)) return null;
  return storedAt + ttlMs;
}

/**
 * The row's expiry stamp as a scan sees it: the stamped `expiresAt` when present, else
 * derived on the fly for a row the schema upgrade never saw (safety net parity with
 * {@link MIGRATIONS}' `1:` step), else `null`.
 */
function stampOf(row: Record<string, unknown>): number | null {
  const stamp = row.expiresAt;
  if (stamp === undefined) return expiresAtOf(row);
  return typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : null;
}

/** One metadata row as {@link CachePersistence.scan} hands it out — never a `value`. */
function toScanRow(row: Record<string, unknown>): ScanRow {
  const tags = Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === 'string') : [];
  return {
    key: row.key as string,
    tags,
    ttlMs: typeof row.ttlMs === 'number' ? row.ttlMs : null,
    storedAt: typeof row.storedAt === 'number' ? row.storedAt : 0,
    expiresAt: stampOf(row),
    ...(typeof row.size === 'number' ? { size: row.size } : {}),
  };
}

/** An empty tag list is "no constraint" (the same reading `query()` gives the wasm core). */
function nonEmptyStrings(list: readonly string[] | undefined): readonly string[] {
  return list === undefined || list.length === 0 ? [] : list;
}

/**
 * Validates a stored schema stamp: a non-negative integer, or `null` when the value is
 * present but unreadable (a corrupt stamp is not a version we can migrate from).
 */
function schemaVersionOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** Walks the migration steps from `from` up to {@link SCHEMA_VERSION}; `null` = unusable. */
function migrate(row: Record<string, unknown>, from: number): Record<string, unknown> | null {
  let current: Record<string, unknown> | null = row;
  for (let version = from; version < SCHEMA_VERSION && current !== null; version += 1) {
    const step = MIGRATIONS[version];
    if (!step) return null; // no known path from this version — treat it as unusable
    current = step(current);
  }
  return current;
}
