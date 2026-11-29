/**
 * Schema v2 tests: eager v1→v2 migration, out-of-line values, cursor-based `scan()`,
 * newer-schema reset and downgrade. These run against the real adapter on `fake-indexeddb`,
 * but seed raw IndexedDB where the test needs to pretend to be an older/newer writer.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

import { createCache, indexedDbPersistence } from '@blaze-cache/core';

const wasmBytes = await readFile(new URL('../pkg/blaze_cache_wasm_bg.wasm', import.meta.url));

const freshIndexedDb = () => {
  globalThis.indexedDB = new IDBFactory();
  // Node has no built-in IndexedDB globals; browsers always provide IDBKeyRange.
  globalThis.IDBKeyRange = IDBKeyRange;
};

const openRaw = (name, version) =>
  new Promise((resolve, reject) => {
    const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('raw open failed'));
  });

const rawRead = async (db, storeName) => {
  const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result ?? []);
    request.onerror = () => reject(request.error ?? new Error('raw read failed'));
  });
};

/** Creates a database at an arbitrary version with the shape of that era. */
async function seed(name, version, rows, { bothStores = false } = {}) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      const database = request.result;
      const entries = database.createObjectStore('entries', { keyPath: 'id' });
      entries.createIndex('ns', 'ns', { unique: false });
      if (bothStores) {
        entries.createIndex('tags', 'tags', { unique: false, multiEntry: true });
        entries.createIndex('expiresAt', 'expiresAt', { unique: false });
        const values = database.createObjectStore('values', { keyPath: 'id' });
        values.createIndex('ns', 'ns', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('seed open failed'));
  });
  if (rows.length > 0) {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('entries', 'readwrite');
      const store = tx.objectStore('entries');
      for (const row of rows) store.put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('seed write failed'));
    });
  }
  db.close();
}

const legacyRow = (key, value, extra = {}) => ({
  id: `default\0${key}`,
  ns: 'default',
  key,
  value,
  tags: [],
  ttlMs: null,
  storedAt: Date.now(),
  ...extra,
});

describe('schema v2 migration', () => {
  it('relocates v1 values, stamps the indexes and hydrates identical records', async () => {
    freshIndexedDb();
    const now = Date.now();
    await seed('migrate', 1, [
      legacyRow('user:1', { name: 'Ada' }, { tags: ['user'], ttlMs: 60_000, v: 1 }),
      legacyRow('permanent', 'forever', { v: 1 }),
      legacyRow('unversioned', 42), // v0 row: both migration steps must chain
    ]);

    const adapter = indexedDbPersistence({ database: 'migrate' });
    const records = await adapter.load();
    assert.equal(records.length, 3);
    assert.deepEqual(Object.fromEntries(records.map((record) => [record.key, record.value])), {
      'user:1': { name: 'Ada' },
      permanent: 'forever',
      unversioned: 42,
    });
    assert.deepEqual(records.find((record) => record.key === 'user:1').tags, ['user']);

    const db = await openRaw('migrate');
    assert.equal(db.version, 2, 'the structural version was bumped once, eagerly');
    for (const row of await rawRead(db, 'entries')) {
      assert.equal(row.v, 2);
      assert.equal('value' in row, false, 'metadata rows no longer carry payloads');
      assert.equal(typeof row.size, 'number');
      assert.equal(typeof row.expiresAt === 'number' || row.expiresAt === null, true);
    }
    const values = await rawRead(db, 'values');
    assert.equal(values.length, 3, 'every v1 payload was moved to the values store');

    // The indexes must contain the *pre-existing* rows too — that is why the rewrite is
    // eager: stamping a row during load would leave it invisible to its own index.
    const tagged = await new Promise((resolve, reject) => {
      const request = db.transaction('entries').objectStore('entries').index('tags').getAll('user');
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error);
    });
    assert.equal(tagged.length, 1);
    const expiring = await new Promise((resolve, reject) => {
      const request = db
        .transaction('entries')
        .objectStore('entries')
        .index('expiresAt')
        .getAll(IDBKeyRange.bound(now, now + 120_000));
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error);
    });
    assert.equal(expiring.length, 1);
    db.close();
    await adapter.close();
  });

  it('resets the namespace when rows were written by a newer schema', async () => {
    freshIndexedDb();
    const warn = console.warn;
    console.warn = () => {};
    try {
      await seed('newer', 3, [{ ...legacyRow('future', 'v99'), v: 99, expiresAt: null, size: 4 }], {
        bothStores: true,
      });
      const adapter = indexedDbPersistence({ database: 'newer' });
      assert.deepEqual(await adapter.load(), []);
      const db = await openRaw('newer');
      assert.deepEqual(await rawRead(db, 'entries'), []);
      db.close();
      await adapter.close();
    } finally {
      console.warn = warn;
    }
  });

  it('opens a database written at a newer version without a VersionError', async () => {
    freshIndexedDb();
    const warn = console.warn;
    console.warn = () => {};
    try {
      await seed('downgrade', 5, [], { bothStores: true });
      const adapter = indexedDbPersistence({ database: 'downgrade' });
      const records = await adapter.load(); // would reject if we asked to open at v2
      assert.deepEqual(records, []);
      await adapter.close();
    } finally {
      console.warn = warn;
    }
  });
});

describe('scan()', () => {
  it('pages metadata without reading value blobs and filters by prefix, tag and expiry', async () => {
    freshIndexedDb();
    const now = Date.now();
    const adapter = indexedDbPersistence({ database: 'scan' });
    await adapter.save([
      {
        key: 'user:1',
        value: { name: 'Ada' },
        tags: ['user', 'a'],
        ttlMs: 60_000,
        storedAt: now,
      },
      {
        key: 'user:2',
        value: { name: 'Grace' },
        tags: ['user'],
        ttlMs: null,
        storedAt: now,
      },
      {
        key: 'image:1',
        value: { url: '/logo' },
        tags: ['asset'],
        ttlMs: 10_000,
        storedAt: now,
      },
    ]);

    const first = await adapter.scan({}, { limit: 2 });
    assert.deepEqual(
      first.rows.map((row) => row.key),
      ['image:1', 'user:1'],
    );
    assert.equal(first.nextCursor, 'default\0user:1');
    assert.equal(first.truncated, true);
    for (const row of first.rows) {
      assert.equal('value' in row, false, 'a scan row never contains a payload');
      assert.equal(typeof row.size, 'number');
    }
    const second = await adapter.scan({}, { limit: 2, cursor: first.nextCursor });
    assert.deepEqual(
      second.rows.map((row) => row.key),
      ['user:2'],
    );
    assert.equal(second.nextCursor, null, 'a full last page has no nextCursor');
    assert.equal(second.truncated, false);

    assert.deepEqual(
      (await adapter.scan({ prefix: 'user:' }, { limit: 10 })).rows.map((row) => row.key),
      ['user:1', 'user:2'],
    );
    assert.deepEqual(
      (await adapter.scan({ tags: { any: ['user'] } }, { limit: 10 })).rows.map((row) => row.key),
      ['user:1', 'user:2'],
    );
    assert.deepEqual(
      (await adapter.scan({ tags: { all: ['user', 'a'] } }, { limit: 10 })).rows.map(
        (row) => row.key,
      ),
      ['user:1'],
    );
    assert.deepEqual(
      (await adapter.scan({ tags: { none: ['user'] } }, { limit: 10 })).rows.map((row) => row.key),
      ['image:1'],
    );
    // A max excludes permanent rows; a min alone includes them.
    assert.deepEqual(
      (await adapter.scan({ ttlRange: { max: 30_000 } }, { limit: 10 })).rows.map((row) => row.key),
      ['image:1'],
    );
    assert.deepEqual(
      (await adapter.scan({ ttlRange: { min: 30_000 } }, { limit: 10 })).rows.map((row) => row.key),
      ['user:1', 'user:2'],
    );

    const db = await openRaw('scan');
    assert.equal((await rawRead(db, 'values')).length, 3, 'scanning never removed a value');
    db.close();
    await adapter.close();
  });

  it('exposes scan through the control only when the adapter implements it', async () => {
    freshIndexedDb();
    const persistent = await createCache({
      wasm: wasmBytes,
      persistence: { database: 'control', namespace: 'app', writeMode: 'immediate' },
    });
    assert.equal(typeof persistent.persistence.scan, 'function');
    persistent.set('k', { hello: 'world' });
    await persistent.flush();
    const page = await persistent.persistence.scan({}, { limit: 10 });
    assert.deepEqual(
      page.rows.map((row) => row.key),
      ['k'],
    );
    assert.equal('value' in page.rows[0], false);
    await persistent.dispose();

    const memoryOnly = await createCache({ wasm: wasmBytes, persistence: false });
    assert.equal(memoryOnly.persistence.scan, undefined);
    await memoryOnly.dispose();
  });
});
