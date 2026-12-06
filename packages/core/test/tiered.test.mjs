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
});
