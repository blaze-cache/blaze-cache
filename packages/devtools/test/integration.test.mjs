/** Devtools against the real wasm cache: snapshots, live events and clean teardown. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { createCache } from '@blaze-cache/core';
import { attach, detach, dispose, list, TAB_ID } from '../dist/index.js';

const wasmBytes = await readFile(
  new URL('../../core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url),
);

describe('integration with @blaze-cache/core', () => {
  it('snapshots a real cache that was created without indexes', async () => {
    dispose();
    const cache = await createCache({ wasm: wasmBytes, persistence: false });
    cache.set('user:1', { name: 'Ada' });
    const handle = attach(cache);
    try {
      const snapshot = handle.snapshot();
      assert.equal(snapshot.kind, 'snapshot');
      assert.equal(snapshot.payload.entries.length, 1);
      assert.equal(snapshot.payload.entries[0].key, 'user:1');
    } finally {
      handle.detach();
      await cache.dispose();
    }
  });

  it('reads a bounded snapshot through query() and follows real events', async () => {
    dispose();
    const cache = await createCache({ wasm: wasmBytes, indexes: true, capacity: 8 });
    cache.set('user:1', { name: 'Ada' }, { tags: ['user'] });
    cache.set('Authorization', 'secret-token');

    const handle = attach(cache, { label: 'live' });
    const seen = [];
    handle.onEvent((event) => seen.push(event));

    const snapshot = handle.snapshot({ maxEntries: 2 });
    assert.equal(snapshot.kind, 'snapshot');
    assert.equal(snapshot.payload.totalEntries, 2);
    const plain = snapshot.payload.entries.find((entry) => entry.key === 'user:1');
    assert.equal(plain.value.kind, 'object');
    assert.deepEqual(plain.tags, ['user']);
    const secret = snapshot.payload.entries.find((entry) => entry.key === '[redacted]');
    assert.equal(secret.value.kind, 'redacted');

    cache.set('user:2', { name: 'Grace' }, { tags: ['user'] });
    assert.ok(seen.some((event) => event.type === 'set' && event.key === 'user:2'));

    assert.equal(detach(handle), 1);
    // The core remains fully usable after the only wildcard listener is gone.
    cache.set('user:3', { name: 'Linus' });
    assert.equal(cache.get('user:3').name, 'Linus');
    await cache.dispose();
  });

  // Regression: the registry once held the unsub that `on()` returns, and that closure
  // retains the event bus — which retains the cache. An attached-but-undropped cache was
  // therefore pinned forever by `list()`'s module-level Map. Detach now goes through
  // `cache.off(listener)` instead, so nothing strongly reaches the cache from the registry.
  it(
    'does not pin a cache the caller has dropped',
    { skip: typeof globalThis.gc !== 'function' ? 'needs --expose-gc' : false },
    async () => {
      dispose();
      let finalized = false;
      const tracker = new FinalizationRegistry(() => {
        finalized = true;
      });
      // The cache lives only inside this scope: afterwards the sole paths to it are the
      // registry's WeakRef and the FinalizationRegistry's own weak registration.
      const handle = await (async () => {
        const cache = await createCache({ wasm: wasmBytes, persistence: false });
        cache.set('user:1', { name: 'Ada' });
        tracker.register(cache, 'dropped-cache');
        const attached = attach(cache, { label: 'leak' });
        assert.equal(attached.snapshot().payload.entries.length, 1, 'the attachment is live');
        return attached;
      })();
      assert.equal(handle.active, true);

      for (let i = 0; i < 20 && !finalized; i += 1) {
        globalThis.gc();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(finalized, true, 'attach() must not retain a dropped cache');
      // The handle notices its cache is gone and prunes itself on the next sweep.
      assert.equal(list().length, 0);
      assert.equal(handle.active, false);
      dispose();
    },
  );

  it('runs every action against a real cache, attributed to this tab', async () => {
    dispose();
    const cache = await createCache({ wasm: wasmBytes, persistence: false, indexes: true });
    const handle = attach(cache, { label: 'actions' });
    const seen = [];
    handle.onEvent((event) => seen.push(event));
    try {
      const actions = handle.actions();
      assert.equal(actions, handle.actions(), 'one stable bundle per cache');

      actions.set('user:1', '{"name":"Ada"}', { ttlMs: 60_000, tags: ['user'] });
      assert.deepEqual(cache.entry('user:1').value, { name: 'Ada' });
      assert.deepEqual(cache.tagsOf('user:1'), ['user']);
      actions.set('greeting', 'hello', { parse: 'text' });
      assert.equal(cache.peek('greeting'), 'hello');

      // Reads must not move the counters the panel is displaying.
      const hitsBefore = cache.stats().hits;
      assert.deepEqual(actions.get('user:1'), { name: 'Ada' });
      assert.equal(cache.stats().hits, hitsBefore);
      assert.equal(actions.summary('user:1').kind, 'object');
      actions.set('authorization', 'Bearer secret');
      assert.deepEqual(actions.summary('authorization'), { kind: 'redacted' });

      assert.equal(actions.touch('user:1', { ttlMs: 120_000 }), true);
      assert.equal(actions.delete('greeting'), true);
      assert.deepEqual(actions.invalidateTags('user'), ['user:1']);
      assert.deepEqual(actions.prune(), []);
      actions.resetStats();
      assert.deepEqual(cache.stats().hits, 0);
      actions.clear();
      assert.equal(cache.size(), 0);

      // The panel's mutations arrive as ordinary cache events stamped with this tab's
      // ids — the attribution multi-tab sync relies on.
      const setEvent = seen.find((event) => event.type === 'set' && event.key === 'user:1');
      assert.ok(setEvent, 'a panel write is visible on the event feed');
      assert.equal(setEvent.clientId, handle.clientId);
      assert.equal(setEvent.tabId, TAB_ID);
      // The feed records the fact of the invalidation; `tags` belongs to the core
      // `CacheEvent` payload, which the wildcard listener upstream of it already saw.
      assert.ok(seen.some((event) => event.type === 'invalidate'));
    } finally {
      handle.detach();
      await cache.dispose();
    }
  });

  it('reports persistence actions as unavailable on a memory-only cache', async () => {
    dispose();
    const cache = await createCache({ wasm: wasmBytes, persistence: false });
    try {
      const actions = attach(cache).actions();
      await assert.rejects(() => actions.flush(), /persistence is disabled/);
      await assert.rejects(() => actions.hydrate(), /persistence is disabled/);
      await assert.rejects(() => actions.rotate('gen-2'), /persistence is disabled/);
    } finally {
      dispose();
      await cache.dispose();
    }
  });

  // The action bundle closes over its cache: caching it on the handle would have pinned
  // the instance through a strong reference. The WeakMap keeps identity stable without
  // turning the registry into a leak.
  it(
    'does not pin a cache through its action bundle',
    { skip: typeof globalThis.gc !== 'function' ? 'needs --expose-gc' : false },
    async () => {
      dispose();
      let finalized = false;
      const tracker = new FinalizationRegistry(() => {
        finalized = true;
      });
      const handle = await (async () => {
        const cache = await createCache({ wasm: wasmBytes, persistence: false });
        cache.set('user:1', { name: 'Ada' });
        const attached = attach(cache, { label: 'actions-leak' });
        // Build the bundle while the cache is alive, then drop every strong path to it.
        assert.equal(attached.actions().get('user:1').name, 'Ada');
        tracker.register(cache, 'dropped-cache');
        return attached;
      })();
      for (let i = 0; i < 20 && !finalized; i += 1) {
        globalThis.gc();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(finalized, true, 'handle.actions() must not retain a dropped cache');
      assert.throws(() => handle.actions(), /has been collected/);
      dispose();
    },
  );
});
