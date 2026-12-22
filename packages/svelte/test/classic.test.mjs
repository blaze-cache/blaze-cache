/**
 * The compatibility path — `setBlazeContext` + `blazeStore(key)`, a `readable` over the
 * shared subscription multiplexer. This is the shape that has to work on Svelte 4 *and*
 * 5, so the probe component is deliberately **legacy** (`export let` + `$:`): `$props()`
 * is itself a rune, would force runes mode, and runes mode forbids `$:` — the compat
 * path cannot be `$props()`-shaped and still exist.
 *
 * Every assertion is reference-based (`Object.is` through `box.value`), because identity
 * is the contract: a clone or a deep proxy would pass a deep-equal test and break
 * consumers that compare cached objects.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EMPTY_STATS, compileView, makeCache, mountView, obj, tick } from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';

const Probe = await compileView(
  'classic-value',
  `<script>
  import { setBlazeContext, blazeStore } from '@blaze-cache/svelte';

  export let cache;
  export let key;
  export let box;
  export let bump;

  setBlazeContext(cache);
  const store = blazeStore(key);

  $: {
    box.value = $store;
    box.renders = (box.renders ?? 0) + 1;
    bump?.();
  }
</script>
<i>probe</i>`,
);

describe('blazeStore (classic store path)', () => {
  it("hands back the cache's live reference and follows replacements", async () => {
    const cache = await makeCache();
    const seed = obj('a');
    cache.set('classic:id', seed);

    const box = {};
    const mounted = mountView(Probe, { cache, key: 'classic:id', box });
    await tick();

    assert.equal(
      box.value,
      seed,
      'the store must hold the exact cached reference — no clone, no proxy',
    );
    assert.equal(box.value, cache.peek('classic:id'), "…and the cache's own current one");

    const next = obj('b');
    cache.set('classic:id', next);
    await tick();
    assert.equal(box.value, next, 'a replacement arrives as the new live reference');
    assert.equal(box.renders, 2, 'exactly one re-run for exactly one replacement');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'teardown leaves no views');
  });

  it('an unrelated key write does not wake the binding', async () => {
    const cache = await makeCache();
    cache.set('classic:stable', obj('x'));

    const box = {};
    const mounted = mountView(Probe, { cache, key: 'classic:stable', box });
    await tick();
    const renders = box.renders;

    cache.set('classic:other', obj('y'));
    await tick();
    assert.equal(box.renders, renders, 'a write to another key must not re-run the binding');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('unmount returns the cache to its exact pre-mount listener state', async () => {
    const cache = await makeCache();
    cache.set('classic:teardown', obj('t'));
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'precondition: a fresh cache has no views',
    );

    const mounted = mountView(Probe, { cache, key: 'classic:teardown', box: {} });
    await tick();
    const during = multiplexerStats(cache);
    assert.equal(during.views, 1, 'one mounted binding is one view');
    assert.equal(during.attached, true, 'the shared wildcard listener is on while it watches');

    await mounted.unmount();
    await tick();
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'teardown must remove the view AND detach the wildcard listener',
    );
  });

  it('N mounts share one wildcard listener; the last unmount removes it', async () => {
    const cache = await makeCache();
    cache.set('classic:shared', obj('s'));

    const mounts = [0, 1, 2].map(() => mountView(Probe, { cache, key: 'classic:shared', box: {} }));
    await tick();
    const during = multiplexerStats(cache);
    assert.equal(during.views, 3, 'one view per mounted binding');
    assert.equal(during.attached, true, '…but a single shared wildcard listener for all three');

    await mounts[0].unmount();
    await mounts[1].unmount();
    await tick();
    assert.equal(
      multiplexerStats(cache).attached,
      true,
      'one binding still watches — the listener must stay',
    );

    await mounts[2].unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'the last unmount detaches it');
  });

  it('fails loudly when no root component set the context', async () => {
    const Orphan = await compileView(
      'classic-orphan',
      `<script>
  import { blazeStore } from '@blaze-cache/svelte';
  blazeStore('orphan');
</script>
<i>probe</i>`,
    );

    const cache = await makeCache();
    assert.throws(
      () => mountView(Orphan, { cache }),
      { message: /setBlazeContext\(cache\)/ },
      'a store with no context must name the fix at initialisation, not fail at first read',
    );
  });
});
