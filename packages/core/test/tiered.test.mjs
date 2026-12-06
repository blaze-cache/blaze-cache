/**
 * Tiered offline storage tests (0.5.0-beta.4).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createCache } from '@blaze-cache/core';

const wasmBytes = await readFile(new URL('../pkg/blaze_cache_wasm_bg.wasm', import.meta.url));
const makeCache = (options = {}) => createCache({ wasm: wasmBytes, ...options });
const freshIndexedDb = () => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
};

describe('tiered mode (beta.4)', () => {
  it('hydrates metadata only and loads values on demand via getAsync', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-basic', debounceMs: 0 } });
    seed.set('a', { v: 1 });
    seed.set('b', { v: 2 });
    await seed.flush();

    const cache = await makeCache({
      persistence: { namespace: 'tiered-basic', tiered: true, debounceMs: 0 },
    });

    // memory-only get stays cold after metadata-only hydrate
    assert.equal(cache.get('a'), undefined);
    assert.equal(cache.get('b'), undefined);

    // getAsync loads from disk into the working set
    assert.deepEqual(await cache.getAsync('a'), { v: 1 });
    assert.deepEqual(cache.get('a'), { v: 1 }); // now resident

    // non-existent key
    assert.equal(await cache.getAsync('missing'), undefined);
    await cache.dispose();
    await seed.dispose();
  });

  it('query() warns and stays memory-only; queryAsync() reads disk metadata', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-query', debounceMs: 0 } });
    seed.set('user:1', { id: 1 }, { tags: ['users'] });
    seed.set('user:2', { id: 2 }, { tags: ['users'] });
    seed.set('post:1', { id: 1 }, { tags: ['posts'] });
    await seed.flush();

    const warnings = [];
    const orig = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const cache = await makeCache({
        indexes: true,
        persistence: { namespace: 'tiered-query', tiered: true, debounceMs: 0 },
      });

      const mem = cache.query({ prefix: 'user:', limit: 10 });
      assert.equal(mem.items.length, 0);
      assert.ok(warnings.some((w) => w.includes('memory-only in tiered mode')));

      const disk = await cache.queryAsync({ prefix: 'user:', limit: 10 });
      assert.deepEqual(disk.items.map((r) => r.key).sort(), ['user:1', 'user:2']);
      assert.equal(disk.nextCursor, null);

      const withValues = await cache.queryAsync({
        prefix: 'user:',
        limit: 10,
        includeValues: true,
        maxEntries: 10,
        maxValueBytes: 10_000,
      });
      assert.equal(withValues.items.length, 2);
      assert.deepEqual(withValues.items.find((r) => r.key === 'user:1').value, { id: 1 });

      await cache.dispose();
    } finally {
      console.warn = orig;
    }
    await seed.dispose();
  });

  it('keeps data when working set evicts (no data loss) via pending flush buffer', async () => {
    freshIndexedDb();
    const cache = await makeCache({
      capacity: 2,
      persistence: { namespace: 'tiered-evict', tiered: true, debounceMs: 0, maxBytes: 1 },
    });
    cache.set('a', 'aaaaa', { sizeHint: 5 });
    cache.set('b', 'bbbbb', { sizeHint: 5 });
    cache.set('c', 'ccccc', { sizeHint: 5 }); // pressure
    await cache.flush();

    // even if evicted from memory, disk has it
    const a = await cache.getAsync('a');
    const b = await cache.getAsync('b');
    const c = await cache.getAsync('c');
    const values = [a, b, c].filter((v) => v !== undefined);
    assert.equal(values.length, 3);
    await cache.dispose();
  });

  // ---------------------------------------------------- regression: beta.4 P1
  it('getAsync never resurrects a key with a queued delete or clear', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-delete', debounceMs: 0 } });
    seed.set('k', 'v1');
    await seed.flush();

    // Long debounce: the delete stays queued while getAsync runs.
    const cache = await makeCache({
      persistence: { namespace: 'tiered-delete', tiered: true, debounceMs: 60_000 },
    });
    cache.delete('k');
    assert.equal(await cache.getAsync('k'), undefined);

    seed.set('other', 'v1');
    await seed.flush();
    cache.clear();
    assert.equal(await cache.getAsync('other'), undefined);

    await cache.dispose();
    await seed.dispose();
  });

  it('getAsync prefers a queued newer value over the stale disk row', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-stale', debounceMs: 0 } });
    seed.set('k', 'v1');
    await seed.flush();

    const cache = await makeCache({
      capacity: 1,
      persistence: { namespace: 'tiered-stale', tiered: true, debounceMs: 60_000 },
    });
    cache.set('k', 'v2'); // dirty, buffered
    cache.set('x', 'x'); // capacity 1 evicts k from memory
    assert.equal(cache.has('k'), false);
    assert.equal(await cache.getAsync('k'), 'v2');

    await cache.flush();
    assert.equal((await cache.persistence.get('k')).value, 'v2');
    await cache.dispose();
    await seed.dispose();
  });

  it('getAsync discards a record loaded across a generation rotate', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const adapter = {
      load: async () => [],
      save: async () => {},
      remove: async () => {},
      clear: async () => {},
      get: async () =>
        gate.then(() => ({
          key: 'k',
          value: 'old-account',
          tags: [],
          ttlMs: null,
          storedAt: Date.now(),
        })),
    };
    const cache = await makeCache({ persistence: { adapter, tiered: true, debounceMs: 0 } });
    const pending = cache.getAsync('k');
    await cache.persistence.rotate('new-account');
    release();
    assert.equal(await pending, undefined);
    assert.equal(cache.has('k'), false);
    await cache.dispose();
  });

  it('invalidateTags purges stored rows that are not resident in memory', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-tags', debounceMs: 0 } });
    seed.set('user:1', 'v', { tags: ['users', 'keep'] });
    seed.set('post:1', 'p', { tags: ['posts'] });
    await seed.flush();

    const cache = await makeCache({
      persistence: { namespace: 'tiered-tags', tiered: true, debounceMs: 0 },
    });
    assert.deepEqual(cache.invalidateTags('users'), []); // nothing resident
    await cache.flush(); // waits for the chained disk sweep, then writes its deletes

    assert.equal(await cache.getAsync('user:1'), undefined);
    assert.equal(await cache.getAsync('post:1'), 'p');
    const page = await cache.queryAsync({ limit: 10 });
    assert.deepEqual(
      page.items.map((r) => r.key),
      ['post:1'],
    );
    await cache.dispose();
    await seed.dispose();
  });

  it('prune reclaims expired stored rows in tiered mode', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-prune', debounceMs: 0 } });
    seed.set('short', 'v', { ttlMs: 30 });
    seed.set('long', 'v');
    await seed.flush();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const cache = await makeCache({
      persistence: { namespace: 'tiered-prune', tiered: true, debounceMs: 0 },
    });
    cache.prune();
    await cache.flush();
    const page = await cache.queryAsync({ limit: 10 });
    assert.deepEqual(
      page.items.map((r) => r.key),
      ['long'],
    );
    await cache.dispose();
    await seed.dispose();
  });

  it('queryAsync flushes queued writes before reading metadata', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-fresh', debounceMs: 0 } });
    seed.set('a', 'v1', { tags: ['old'] });
    await seed.flush();

    const cache = await makeCache({
      persistence: { namespace: 'tiered-fresh', tiered: true, debounceMs: 60_000 },
    });
    cache.set('a', 'v2', { tags: ['new'] }); // dirty, not flushed
    const page = await cache.queryAsync({ limit: 10 });
    assert.deepEqual(page.items.find((r) => r.key === 'a')?.tags, ['new']);
    await cache.dispose();
    await seed.dispose();
  });

  it('queryAsync re-anchors the cursor when a cap truncates the page', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-cap', debounceMs: 0 } });
    seed.set('a', 'aaaa');
    seed.set('b', 'bbbb');
    await seed.flush();

    const cache = await makeCache({
      persistence: { namespace: 'tiered-cap', tiered: true, debounceMs: 0 },
    });
    const first = await cache.queryAsync({
      limit: 10,
      includeValues: true,
      maxEntries: 1,
      maxValueBytes: 1000,
    });
    assert.deepEqual(
      first.items.map((r) => r.key),
      ['a'],
    );
    assert.equal(first.truncated, true);
    assert.equal(first.nextCursor, 'a');

    const second = await cache.queryAsync({
      limit: 10,
      cursor: first.nextCursor,
      includeValues: true,
      maxEntries: 1,
      maxValueBytes: 1000,
    });
    assert.deepEqual(
      second.items.map((r) => r.key),
      ['b'],
    );
    await cache.dispose();
    await seed.dispose();
  });

  it('a failed persistence attach disables tiered mode instead of evicting unbacked values', async () => {
    const failing = {
      load: async () => {
        throw new Error('blocked');
      },
      save: async () => {},
      remove: async () => {},
      clear: async () => {},
    };
    const cache = await makeCache({
      persistence: { adapter: failing, tiered: true, maxBytes: 1, debounceMs: 0 },
    });
    assert.equal(cache.persistence.enabled, false);
    cache.set('a', 'value', { sizeHint: 100 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Without an adapter, tiered eviction would delete the only copy.
    assert.equal(cache.has('a'), true);
    await cache.dispose();
  });

  // ---------------------------------------------------- regression: beta.4 P2
  it('persists the sizeHint on the metadata row', async () => {
    freshIndexedDb();
    const cache = await makeCache({
      persistence: { namespace: 'tiered-size', tiered: true, debounceMs: 0 },
    });
    cache.set('obj', { a: 1 }, { sizeHint: 4096 });
    await cache.flush();
    const page = await cache.persistence.scan({}, { limit: 10 });
    assert.equal(page.rows[0]?.size, 4096);
    await cache.dispose();
  });

  it('keeps writes beyond maxRecords queued instead of dropping them', async () => {
    const rows = new Map();
    const adapter = {
      load: async () => [...rows.values()],
      save: async (records) => records.forEach((record) => rows.set(record.key, record)),
      remove: async (keys) => keys.forEach((key) => rows.delete(key)),
      clear: async () => rows.clear(),
    };
    const cache = await makeCache({
      persistence: { adapter, debounceMs: 0, maxRecords: 1 },
    });
    cache.set('a', 1);
    cache.set('b', 2);
    await cache.flush();
    // The overflow pass is scheduled after the first one settles.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([...rows.keys()].sort(), ['a', 'b']);
    await cache.dispose();
  });

  it('queryAsync excludes expired rows', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-expired', debounceMs: 0 } });
    seed.set('short', 'v', { ttlMs: 30 });
    seed.set('long', 'v');
    await seed.flush();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const cache = await makeCache({
      persistence: { namespace: 'tiered-expired', tiered: true, debounceMs: 0 },
    });
    const page = await cache.queryAsync({ limit: 10 });
    assert.deepEqual(
      page.items.map((row) => row.key),
      ['long'],
    );
    await cache.dispose();
    await seed.dispose();
  });

  it('queryAsync fallback applies tags and ttlRange for adapters without scan', async () => {
    const rows = new Map();
    const adapter = {
      load: async () => [...rows.values()],
      save: async (records) => records.forEach((record) => rows.set(record.key, record)),
      remove: async (keys) => keys.forEach((key) => rows.delete(key)),
      clear: async () => rows.clear(),
      keys: async () => [...rows.keys()],
    };
    const now = Date.now();
    rows.set('u1', { key: 'u1', value: 1, tags: ['users'], ttlMs: 60_000, storedAt: now });
    rows.set('p1', { key: 'p1', value: 2, tags: ['posts'], ttlMs: null, storedAt: now });
    const cache = await makeCache({ persistence: { adapter, tiered: true, debounceMs: 0 } });
    const tagged = await cache.queryAsync({ tags: { all: ['users'] }, limit: 10 });
    assert.deepEqual(
      tagged.items.map((row) => row.key),
      ['u1'],
    );
    // A max excludes permanent rows.
    const fresh = await cache.queryAsync({ ttlRange: { max: 30_000 }, limit: 10 });
    assert.deepEqual(
      fresh.items.map((row) => row.key),
      [],
    );
    await cache.dispose();
  });

  it('queryAsync includeValues does not move hit/miss statistics', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-stats', debounceMs: 0 } });
    seed.set('a', 'v');
    await seed.flush();

    const cache = await makeCache({
      persistence: { namespace: 'tiered-stats', tiered: true, debounceMs: 0 },
    });
    const before = cache.stats();
    const page = await cache.queryAsync({
      limit: 10,
      includeValues: true,
      maxEntries: 10,
      maxValueBytes: 1000,
    });
    assert.equal(page.items.length, 1);
    const after = cache.stats();
    assert.equal(after.hits, before.hits);
    assert.equal(after.misses, before.misses);
    await cache.dispose();
    await seed.dispose();
  });

  it('queryAsync reports withTotal and pages a where-filtered full scan', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-where', debounceMs: 0 } });
    for (const key of ['a', 'b', 'c', 'd', 'e']) seed.set(key, key);
    await seed.flush();

    const cache = await makeCache({
      persistence: { namespace: 'tiered-where', tiered: true, debounceMs: 0 },
    });
    const counted = await cache.queryAsync({ limit: 2, withTotal: true });
    assert.equal(counted.total, 5);
    assert.deepEqual(
      counted.items.map((row) => row.key),
      ['a', 'b'],
    );

    const first = await cache.queryAsync({
      limit: 2,
      fullScan: true,
      where: (row) => row.key !== 'b',
    });
    assert.deepEqual(
      first.items.map((row) => row.key),
      ['a', 'c'],
    );
    assert.equal(first.nextCursor, 'c');
    const second = await cache.queryAsync({
      limit: 2,
      fullScan: true,
      cursor: first.nextCursor,
      where: (row) => row.key !== 'b',
    });
    assert.deepEqual(
      second.items.map((row) => row.key),
      ['d', 'e'],
    );
    await cache.dispose();
    await seed.dispose();
  });

  it('getAsync honours restoreExpired in tiered mode', async () => {
    freshIndexedDb();
    const seed = await makeCache({ persistence: { namespace: 'tiered-restore', debounceMs: 0 } });
    seed.set('stale', 'v', { ttlMs: 30 });
    await seed.flush();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const cache = await makeCache({
      persistence: {
        namespace: 'tiered-restore',
        tiered: true,
        debounceMs: 0,
        restoreExpired: true,
      },
    });
    assert.equal(await cache.getAsync('stale'), 'v');
    assert.ok((cache.ttl('stale') ?? 0) > 0);
    await cache.dispose();
    await seed.dispose();
  });

  it('degrades to memory-only on a quota error instead of evicting or retrying', async () => {
    const adapter = {
      load: async () => [],
      save: async () => {
        const error = new Error('storage full');
        error.name = 'QuotaExceededError';
        throw error;
      },
      remove: async () => {},
      clear: async () => {},
      close: async () => {},
    };
    const cache = await makeCache({
      persistence: { adapter, tiered: true, maxBytes: 1, debounceMs: 0 },
    });
    cache.set('a', 'value', { sizeHint: 100 });
    await assert.rejects(() => cache.flush(), /storage full/);
    assert.equal(cache.persistence.enabled, false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Both the value and its working-set budget survive the degrade.
    assert.equal(cache.has('a'), true);
    await cache.dispose();
  });
});
