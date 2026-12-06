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
});
