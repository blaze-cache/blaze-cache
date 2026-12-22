/**
 * `blazeQueryStore`: the live page over the shared multiplexer, cursor paging through
 * `loadMore()`/`refresh()`, the indexes-off setup throw, and the tiered `queryAsync()`
 * path (mirroring `@blaze-cache/react`'s suite — same cases, same expectations, one
 * binding idioms apart).
 *
 * The probe captures the readable itself (`box.store`), so tests read state through
 * `get()`: a synchronous read of the store's current value, independent of when the
 * component's `$:` block flushes.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { get } from 'svelte/store';

import { EMPTY_STATS, compileView, makeCache, mountView, tick } from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';

/** core's exact setup failure — matched by message, as the binding itself does. */
const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

const keysOf = (state) => state.items.map((item) => item.key);

const Probe = await compileView(
  'classic-query',
  `<script>
  import { setBlazeContext, blazeQueryStore } from '@blaze-cache/svelte';

  export let cache;
  export let filter;
  export let options;
  export let box;

  setBlazeContext(cache);
  const page = blazeQueryStore(filter, options);
  box.store = page;

  $: {
    box.state = $page;
    box.renders = (box.renders ?? 0) + 1;
  }
</script>
<i>probe</i>`,
);

describe('blazeQueryStore', () => {
  it('renders the current page and re-runs it on every mutation', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 3; i += 1) cache.set(`todos:item${i}`, { n: i });

    const box = {};
    const mounted = mountView(Probe, { cache, filter: { prefix: 'todos:', limit: 10 }, box });
    await tick();
    assert.equal(box.state.status, 'ready');
    assert.equal(box.state.items.length, 3);

    cache.set('todos:item4', { n: 4 });
    await tick();
    assert.equal(box.state.items.length, 4, 'the shared multiplexer re-ran the filter');
    assert.equal(get(box.store).items.length, 4, 'the store itself carries the fresh page');

    cache.delete('todos:item1');
    await tick();
    assert.equal(box.state.items.length, 3);

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'the query view is torn down');
  });

  it('accepts a fullScan filter on an unindexed cache — core allows it, so does the store', async () => {
    const cache = await makeCache(); // indexes off
    cache.set('scan:a', { n: 1 });
    cache.set('scan:b', { n: 2 });

    const box = {};
    const mounted = mountView(Probe, { cache, filter: { limit: 10, fullScan: true }, box });
    await tick();
    assert.equal(box.state.status, 'ready');
    assert.equal(box.state.items.length, 2);

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('throws core’s setup error during initialisation when indexes are off', async () => {
    const cache = await makeCache(); // indexes off
    assert.throws(
      () => mountView(Probe, { cache, filter: { prefix: 'x:', limit: 10 }, box: {} }),
      { message: SETUP_ERROR },
      'an indexes-off configuration must throw at initialisation, not render "no results"',
    );
  });

  it('pages with loadMore, stops on the last page, and restarts with refresh', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 5; i += 1) cache.set(`page:item${i}`, { n: i });

    const box = {};
    const mounted = mountView(Probe, { cache, filter: { prefix: 'page:', limit: 2 }, box });
    await tick();

    let state = get(box.store);
    assert.equal(state.status, 'ready');
    assert.equal(state.items.length, 2, 'the first page is the filter’s limit');
    assert.ok(state.nextCursor, 'three matches follow — a cursor must be offered');
    const firstKeys = keysOf(state);

    state.loadMore();
    state = get(box.store);
    assert.notDeepEqual(keysOf(state), firstKeys, 'loadMore advanced to the second page');
    assert.equal(state.items.length, 2);

    // Walk to the end: cursors page, they do not accumulate.
    while (get(box.store).nextCursor) get(box.store).loadMore();
    const lastKeys = keysOf(get(box.store));
    assert.ok(lastKeys.length <= 2, 'the final page holds the remainder');

    get(box.store).loadMore();
    assert.deepEqual(keysOf(get(box.store)), lastKeys, 'loadMore on the last page is a no-op');

    get(box.store).refresh();
    assert.deepEqual(keysOf(get(box.store)), firstKeys, 'refresh restarts at page one');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('tiered mode opens on pending, settles without an event, and holds the page across loadMore', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 5; i += 1) cache.set(`disk:k${i}`, { n: i });

    const box = {};
    const mounted = mountView(Probe, {
      cache,
      filter: { prefix: 'disk:', limit: 2 },
      options: { tiered: true },
      box,
    });

    // Synchronous read, before any microtask: the seeded state is `pending` until the
    // store's own first `queryAsync()` settles (`.then` can never run synchronously).
    assert.equal(
      get(box.store).status,
      'pending',
      'tiered mode opens on pending before its first fetch',
    );

    await tick();
    let state = get(box.store);
    assert.equal(state.status, 'ready', 'and settles without an event — the store fetched it');
    assert.equal(state.items.length, 2);
    const firstKeys = keysOf(state);

    state.loadMore();
    state = get(box.store);
    assert.equal(state.status, 'ready', 'no flash of a pending page mid-fetch');
    assert.deepEqual(
      keysOf(state),
      firstKeys,
      'the current page stays visible until the fresh one lands',
    );

    await tick();
    state = get(box.store);
    assert.notDeepEqual(keysOf(state), firstKeys, 'queryAsync delivered the next page');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('tiered mode reports a setup failure as an error state instead of throwing', async () => {
    const cache = await makeCache(); // indexes off
    const box = {};
    // No throw at initialisation: tiered has no synchronous read to fail on.
    const mounted = mountView(Probe, {
      cache,
      filter: { prefix: 'x:', limit: 5 },
      options: { tiered: true },
      box,
    });

    await tick();
    const state = get(box.store);
    assert.equal(state.status, 'error', 'the rejection surfaces as the async view’s error state');
    assert.equal(state.error?.message, SETUP_ERROR, 'with core’s exact configuration message');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });
});
