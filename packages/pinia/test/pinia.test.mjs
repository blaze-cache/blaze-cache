/**
 * The plugin's two directions and the restore contract between them: write-through under
 * the `pinia:<store>$<record>` key, hydration that writes and broadcasts nothing, the
 * loop an invalidation used to cause, the baseline that keeps a stale record from
 * clobbering an edit, and exact teardown on `$dispose`.
 *
 * Import order matters: `./support.mjs` first (it installs the happy-dom window before
 * anything pulls in `vue`).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  countWrites,
  EMPTY_STATS,
  installBlaze,
  keyFor,
  makeCache,
  mountStore,
  tagsFor,
  tick,
} from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';
import { createPinia, defineStore } from 'pinia';
import { createApp, isReactive, shallowRef, toRaw } from 'vue';
import { createBlazePlugin } from '@blaze-cache/vue';
import { blazePiniaPlugin, purgeBlazePinia } from '@blaze-cache/pinia';

/**
 * A setup store whose single state field is a `shallowRef` — the by-reference shape.
 * Bound by default (`blaze: {}`); pass a configuration to customize key/tags/pick.
 */
const valueStore = (id, blaze = {}) =>
  defineStore(
    id,
    () => {
      const value = shallowRef();
      return { value };
    },
    { blaze },
  );

describe('write-through', () => {
  it('persists a change to its key, tagged for the purge helpers', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    const useCart = valueStore('cart');
    const cart = useCart(pinia);

    // Nothing has changed yet, so nothing has been written: the writer is event-driven.
    assert.equal(cache.has(keyFor('cart')), false, 'an untouched store must not be persisted');

    cart.value = { n: 2 };
    assert.deepEqual(cache.get(keyFor('cart')), { value: { n: 2 } });
    assert.deepEqual([...cache.tagsOf(keyFor('cart'))].sort(), [...tagsFor('cart')].sort());
  });

  it('honours a custom `key` and folds `tags` in beneath the hierarchy', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    const useDraft = valueStore('editor', { key: 'draft', tags: ['session'] });
    const draft = useDraft(pinia);

    draft.value = 'hello';
    assert.ok(cache.has('pinia:editor$draft'), 'the record lives under blaze.key, not `state`');
    assert.equal(cache.has(keyFor('editor')), false, 'the default key was not written instead');
    assert.deepEqual([...cache.tagsOf('pinia:editor$draft')].sort(), [
      'framework',
      'pinia',
      'pinia:editor',
      'session',
    ]);
  });

  it('writes plain data — never a reactive proxy', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    const usePrefs = defineStore('prefs', {
      state: () => ({ nested: { a: 1 }, n: 0 }),
      blaze: {},
    });
    const prefs = usePrefs(pinia);

    prefs.nested = { a: 2 };
    const record = cache.get(keyFor('prefs'));
    assert.ok(
      Object.is(record.nested, toRaw(prefs.nested)),
      'the cache must hold the object itself, not Vue’s proxy of it',
    );
    assert.equal(
      isReactive(record.nested),
      false,
      'a persisted proxy would not survive a tab boundary',
    );
  });

  it('skips a write that would not change the record', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    const usePartial = defineStore('partial', {
      state: () => ({ kept: undefined, ignored: undefined }),
      blaze: { pick: ['kept'] },
    });
    const partial = usePartial(pinia);

    const writes = countWrites(cache);
    partial.kept = 'x';
    assert.equal(writes.writes, 1, 'the picked field changed, so the record was written');

    // An unpicked field changes the store but not the record: same snapshot, no write.
    const before = writes.writes;
    partial.ignored = 'y';
    assert.equal(writes.writes, before, 'an unpicked change must not reach the cache');
    assert.deepEqual(cache.get(keyFor('partial')), { kept: 'x' });
    writes.restore();
  });

  it('reports a failing write instead of throwing out of the mutation', async () => {
    const cache = await makeCache();
    const reported = [];
    const { pinia } = installBlaze(cache, {
      onError: (error, source) => reported.push([error, source]),
    });
    const useCart = valueStore('broken');
    const cart = useCart(pinia);

    const original = cache.set;
    cache.set = () => {
      throw new Error('disk full');
    };
    try {
      cart.value = { n: 1 }; // must not throw: the store changed, the write failed
    } finally {
      cache.set = original;
    }

    assert.equal(reported.length, 1, 'the failure must reach the plugin’s onError exactly once');
    assert.equal(reported[0][1], 'imperative');
    assert.match(String(reported[0][0].message), /disk full/);
  });
});

describe('the restore contract', () => {
  it('hydrates from the cache with zero writes and zero broadcasts', async () => {
    const cache = await makeCache();
    cache.set(keyFor('seeded'), { value: { n: 7 } }, { tags: tagsFor('seeded') });

    let sets = 0;
    const detach = cache.on((event) => {
      if (event.type === 'set') sets += 1;
    });
    const writes = countWrites(cache);
    try {
      const { pinia } = installBlaze(cache);
      const useSeeded = valueStore('seeded');
      const seeded = useSeeded(pinia);

      assert.equal(seeded.value.n, 7, 'the record hydrated the store');
      assert.equal(writes.writes, 0, 'a restore must not write the cache back');
      assert.equal(sets, 0, 'a restore must not broadcast to other tabs');
    } finally {
      writes.restore();
      detach();
    }
  });

  it('is insert-if-absent: a field the record omits keeps its default', async () => {
    const cache = await makeCache();
    cache.set(keyFor('prefs'), { theme: 'dark' });
    const { pinia } = installBlaze(cache);
    const usePrefs = defineStore('prefs', {
      state: () => ({ theme: 'light', locale: 'en' }),
      blaze: {},
    });
    const prefs = usePrefs(pinia);

    assert.equal(prefs.theme, 'dark', 'the field the record carried was restored');
    assert.equal(prefs.locale, 'en', 'the field it omitted kept what `state()` gave it');
  });

  it('preserves the record’s reference all the way into the store', async () => {
    const cache = await makeCache();
    const seed = { n: 7 };
    cache.set(keyFor('identity'), { value: seed });
    const { pinia } = installBlaze(cache);
    const useIdentity = valueStore('identity');
    const identity = useIdentity(pinia);

    assert.ok(
      Object.is(identity.value, seed),
      'the store must hold the cache’s own object — no clone, no proxy',
    );
  });

  it('clears on invalidation and lets the next record back in, without looping', async () => {
    const cache = await makeCache();
    cache.set(keyFor('loop'), { value: { n: 1 } }, { tags: tagsFor('loop') });
    const writes = countWrites(cache);
    try {
      const { pinia } = installBlaze(cache);
      const useLoop = valueStore('loop');
      const loop = useLoop(pinia);
      assert.equal(loop.value.n, 1, 'hydrated');
      assert.equal(writes.writes, 0, 'hydration wrote nothing');

      cache.invalidateTags(...tagsFor('loop'));
      await tick();
      assert.equal(loop.value, undefined, 'invalidation cleared the store');
      assert.equal(writes.writes, 0, 'clearing must not write the record back — that is the loop');

      cache.set(keyFor('loop'), { value: { n: 2 } }, { tags: tagsFor('loop') });
      const writesBefore = writes.writes; // the test's own write is not the binding's
      await tick();
      assert.equal(loop.value.n, 2, 'the next record repopulates the cleared store');
      assert.equal(writes.writes, writesBefore, 'repopulation is a read, not a write');
    } finally {
      writes.restore();
    }
  });
});

describe('the baseline', () => {
  it('applies a record to a store that has not diverged', async () => {
    const cache = await makeCache();
    cache.set(keyFor('live'), { value: { n: 1 } }, { tags: tagsFor('live') });
    const { pinia } = installBlaze(cache);
    const useLive = valueStore('live');
    const live = useLive(pinia);
    assert.equal(live.value.n, 1);

    cache.set(keyFor('live'), { value: { n: 5 } }, { tags: tagsFor('live') });
    await tick();
    assert.equal(live.value.n, 5, 'an untouched store follows the cache');
  });

  it('keeps a local edit when a stale record lands', async () => {
    const cache = await makeCache();
    cache.set(keyFor('guard'), { value: { n: 1 } }, { tags: tagsFor('guard') });
    const { pinia } = installBlaze(cache);
    const useGuard = valueStore('guard');
    const guard = useGuard(pinia);
    assert.equal(guard.value.n, 1);

    guard.value = { n: 'local' };
    assert.equal(cache.get(keyFor('guard')).value.n, 'local', 'the edit was written through');

    cache.set(keyFor('guard'), { value: { n: 'stale' } }, { tags: tagsFor('guard') });
    await tick();
    assert.equal(guard.value.n, 'local', 'a late record must not clobber an edit in progress');
  });

  it('re-opens after an invalidation, so the store can follow the cache again', async () => {
    const cache = await makeCache();
    cache.set(keyFor('reopen'), { value: { n: 1 } }, { tags: tagsFor('reopen') });
    const { pinia } = installBlaze(cache);
    const useReopen = valueStore('reopen');
    const reopen = useReopen(pinia);

    reopen.value = { n: 'local' };
    cache.set(keyFor('reopen'), { value: { n: 'stale' } }, { tags: tagsFor('reopen') });
    await tick();
    assert.equal(reopen.value.n, 'local', 'sealed while the edit stands');

    cache.invalidateTags(...tagsFor('reopen'));
    await tick();
    assert.equal(reopen.value, undefined, 'invalidation still clears');

    cache.set(keyFor('reopen'), { value: { n: 'fresh' } }, { tags: tagsFor('reopen') });
    await tick();
    assert.equal(reopen.value.n, 'fresh', 'and the store follows the cache once it is clean');
  });
});

describe('lifecycle', () => {
  it('attaches one shared listener and removes it on $dispose', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    const useCart = valueStore('cart');
    const cart = useCart(pinia);

    assert.deepEqual(multiplexerStats(cache), { ...EMPTY_STATS, views: 1, attached: true });

    cart.$dispose();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, '$dispose must leave no view behind');

    // …and the writer goes with it: the store is inert once disposed.
    const writes = countWrites(cache);
    cart.value = { n: 99 };
    assert.equal(writes.writes, 0, 'a disposed store must not write through');
    writes.restore();
  });

  it('stays alive while its component unmounts — stores outlive components', async () => {
    const cache = await makeCache();
    const useCart = valueStore('cart');
    const { unmount, store } = mountStore(cache, useCart);

    store().value = { n: 1 };
    assert.deepEqual(cache.get(keyFor('cart')), { value: { n: 1 } });

    unmount(); // the component is gone; the store (and its binding) is not
    await tick();
    assert.deepEqual(
      multiplexerStats(cache),
      { ...EMPTY_STATS, views: 1, attached: true },
      'tearing down the component must not tear down the store’s binding',
    );

    store().value = { n: 2 };
    assert.deepEqual(cache.get(keyFor('cart')), { value: { n: 2 } }, 'still writing through');
  });

  it('leaves stores that never declared `blaze` alone', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    const usePlain = defineStore('plain', () => {
      const value = shallowRef();
      return { value };
    });
    const plain = usePlain(pinia);

    plain.value = { n: 1 };
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'no listener was attached');
    assert.equal(cache.has(keyFor('plain')), false, 'nothing was persisted');
  });

  it('names the missing Vue plugin when a `blaze` store is created without one', () => {
    const app = createApp({ render: () => null });
    const pinia = createPinia().use(blazePiniaPlugin);
    app.use(pinia);

    assert.throws(() => valueStore('orphan')(pinia), /createBlazePlugin/);
  });
});

describe('purgeBlazePinia', () => {
  it('purges one store without reaching sideways into another', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    valueStore('cart')(pinia).value = { n: 1 };
    valueStore('cart2')(pinia).value = { n: 2 };
    cache.set('unrelated:key', { n: 3 });

    assert.deepEqual(purgeBlazePinia(cache, 'cart'), [keyFor('cart')]);
    assert.equal(cache.has(keyFor('cart')), false, 'the named store was purged');
    assert.ok(cache.has(keyFor('cart2')), 'a store whose id merely starts the same way survived');
    assert.ok(cache.has('unrelated:key'), 'purging pinia never reaches another binding');
  });

  it('purges every pinia record, and only those', async () => {
    const cache = await makeCache();
    const { pinia } = installBlaze(cache);
    valueStore('cart')(pinia).value = { n: 1 };
    valueStore('editor')(pinia).value = { n: 2 };
    cache.set('unrelated:key', { n: 3 });

    assert.deepEqual(purgeBlazePinia(cache).sort(), [keyFor('cart'), keyFor('editor')].sort());
    assert.deepEqual(cache.keys(), ['unrelated:key']);
  });
});
