/**
 * `useBlazeQuery`: the setup-error throw, pages that re-run through the shared
 * multiplexer, content-based subscription identity (never object identity), cursor
 * paging, and a getter filter that follows reactive state.
 *
 * Import order matters: `./support.mjs` first (it installs the happy-dom window before
 * anything pulls in `vue`).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EMPTY_STATS, makeCache, mount, mountCapturing, tick } from './support.mjs';
import { instrumentCache, multiplexerStats } from '@blaze-cache/integration-core';
import { shallowRef, watch } from 'vue';
import { useBlazeQuery } from '@blaze-cache/vue';

/** core's exact setup failure — the composable must rethrow it verbatim. */
const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

/** The keys of a page, in order — `items` entries carry their cache key. */
const keysOf = (state) => state.items.map((item) => item.key);

describe('useBlazeQuery', () => {
  it('throws core’s setup error during setup when indexes are off', async () => {
    const cache = await makeCache(); // indexes deliberately off
    const handle = mountCapturing(
      () => ({ page: useBlazeQuery({ prefix: 'unindexed:', limit: 10 }) }),
      { cache },
    );

    assert.equal(handle.errors.length, 1);
    assert.equal(
      handle.errors[0].message,
      SETUP_ERROR,
      'the composable throws core’s exact message — naming indexes: true — not an empty page',
    );
    handle.unmount();
  });

  it('renders the current page and re-runs it on every mutation', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 3; i += 1) cache.set(`todos:item${i}`, { n: i });

    const handle = mount(cache, () => ({
      page: useBlazeQuery({ prefix: 'todos:', limit: 10 }),
    }));
    const page = handle.ctx.page;
    assert.equal(page.value.status, 'ready');
    assert.deepEqual(keysOf(page.value), ['todos:item1', 'todos:item2', 'todos:item3']);

    cache.set('todos:item4', { n: 4 });
    await tick();
    assert.equal(page.value.items.length, 4, 'the shared multiplexer re-ran the filter');

    cache.delete('todos:item1');
    await tick();
    assert.equal(page.value.items.length, 3);

    handle.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('subscribes by filter content, not by the object the getter rebuilt', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('stable:a', { n: 1 });

    const probe = instrumentCache(cache);
    const handle = mount(cache, () => {
      const dep = shallowRef(0);
      const page = useBlazeQuery(() => {
        dep.value; // tracked — re-runs the getter without changing the filter's content
        return { prefix: 'stable:', limit: 10 };
      });
      return { dep, page };
    });
    assert.equal(handle.ctx.page.value.items.length, 1);
    const afterMount = probe.registrations();

    handle.ctx.dep.value += 1; // a brand-new filter object, byte-for-byte equivalent
    assert.equal(
      probe.registrations(),
      afterMount,
      'an equivalent filter must not tear down the subscription',
    );
    assert.equal(multiplexerStats(cache).views, 1);

    handle.unmount();
  });

  it('follows a reactive prefix through the getter form', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('alpha:one', { n: 1 });
    cache.set('beta:two', { n: 2 });

    const handle = mount(cache, () => {
      const prefix = shallowRef('alpha:');
      return { prefix, page: useBlazeQuery(() => ({ prefix: prefix.value, limit: 10 })) };
    });
    assert.deepEqual(keysOf(handle.ctx.page.value), ['alpha:one']);

    handle.ctx.prefix.value = 'beta:';
    assert.deepEqual(
      keysOf(handle.ctx.page.value),
      ['beta:two'],
      'the new filter is read synchronously — no scheduled gap',
    );

    handle.unmount();
  });

  it('pages with loadMore and restarts at page one with refresh', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 4; i += 1) cache.set(`page:k${i}`, { n: i });

    const handle = mount(cache, () => ({
      page: useBlazeQuery({ prefix: 'page:', limit: 2 }),
    }));
    const state = () => handle.ctx.page.value;

    const firstPage = keysOf(state());
    assert.equal(firstPage.length, 2);
    assert.notEqual(state().nextCursor, null, 'more matches follow');

    state().loadMore();
    const secondPage = keysOf(state());
    assert.equal(secondPage.length, 2);
    assert.notDeepEqual(secondPage, firstPage, 'loadMore follows nextCursor');
    assert.equal(state().nextCursor, null, 'page two is the last');

    state().loadMore();
    assert.deepEqual(keysOf(state()), secondPage, 'loadMore on the last page is a no-op');

    state().refresh();
    assert.deepEqual(keysOf(state()), firstPage, 'refresh restarts from page one');

    handle.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('honours a cursor the filter itself carried, and refresh strips it', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 5; i += 1) cache.set(`cursor:k${i}`, { n: i });

    const handle = mount(cache, () => ({
      page: useBlazeQuery({ prefix: 'cursor:', limit: 2, cursor: 'cursor:k3' }),
    }));
    assert.deepEqual(
      keysOf(handle.ctx.page.value),
      ['cursor:k4', 'cursor:k5'],
      'the carried cursor opens page two',
    );

    handle.ctx.page.value.refresh();
    assert.deepEqual(
      keysOf(handle.ctx.page.value),
      ['cursor:k1', 'cursor:k2'],
      'refresh overrides even a filter-supplied cursor',
    );

    handle.unmount();
  });

  it('still runs with an explicit fullScan when indexes are off', async () => {
    const cache = await makeCache();
    cache.set('scan:a', { n: 1 });
    cache.set('scan:b', { n: 2 });

    const handle = mount(cache, () => ({ page: useBlazeQuery({ limit: 10, fullScan: true }) }));
    assert.equal(handle.ctx.page.value.status, 'ready');
    assert.equal(handle.ctx.page.value.items.length, 2);
    assert.equal(handle.ctx.page.value.error, undefined);

    handle.unmount();
  });

  it('coalesces a burst of mutations into one page update', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('burst:k0', { n: 0 });

    let updates = 0;
    const handle = mount(cache, () => {
      const page = useBlazeQuery({ prefix: 'burst:', limit: 20 });
      watch(
        page,
        () => {
          updates += 1;
        },
        { flush: 'sync' },
      );
      return { page };
    });

    for (let i = 1; i <= 10; i += 1) cache.set(`burst:k${i}`, { n: i });
    assert.equal(updates, 0, 'the burst is batched into a microtask');
    await tick();
    assert.equal(updates, 1, 'ten rapid writes produced exactly one page update');
    assert.equal(handle.ctx.page.value.items.length, 11, 'the seed plus all ten writes');

    handle.unmount();
  });
});
