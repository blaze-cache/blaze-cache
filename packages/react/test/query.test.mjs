/**
 * `useBlazeQueryState`: subscriptions keyed by filter *content*, cursor paging, the
 * setup-error throw, and the tiered `queryAsync()` path.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { act, createElement as h } from 'react';

import { instrumentCache, multiplexerStats } from '@blaze-cache/integration-core';
import { BlazeProvider, useBlazeQueryState } from '@blaze-cache/react';

import { captureConsoleErrors, makeBoundary, makeCache, render, tick } from './support.mjs';

const SETUP_ERROR =
  '[blaze-cache] query() requires createCache({ indexes: true }) (or an explicit fullScan: true).';

const keysOf = (state) => state.items.map((item) => item.key);

describe('useBlazeQueryState', () => {
  it('renders the current page and re-runs it on every mutation', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 3; i += 1) cache.set(`todos:item${i}`, { n: i });

    let latest;
    const Probe = () => {
      const state = useBlazeQueryState({ prefix: 'todos:', limit: 10 });
      latest = state;
      return h('i', null, `${state.status}:${state.items.length}`);
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(view.text(), 'ready:3');

    await act(async () => {
      cache.set('todos:item4', { n: 4 });
    });
    assert.equal(view.text(), 'ready:4', 'the shared multiplexer re-ran the filter');

    await act(async () => {
      cache.delete('todos:item1');
    });
    assert.equal(view.text(), 'ready:3');

    await view.unmount();
    assert.equal(multiplexerStats(cache).views, 0);
  });

  it('subscribes by filter content, not object identity', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('stable:a', { n: 1 });

    const probe = instrumentCache(cache);
    const Probe = () => {
      // A brand-new object every render — the exact thing that must not resubscribe.
      const state = useBlazeQueryState({ prefix: 'stable:', limit: 10 });
      return h('i', null, String(state.items.length));
    };
    const tree = () => h(BlazeProvider, { cache }, h(Probe));

    const view = await render(tree());
    assert.equal(view.text(), '1');
    const afterMount = probe.registrations();

    for (let i = 0; i < 3; i += 1) await view.rerender(tree());

    assert.equal(
      probe.registrations(),
      afterMount,
      'an equivalent inline filter must not tear down the subscription',
    );
    assert.equal(multiplexerStats(cache).views, 1);
    await view.unmount();
  });

  it('switches pages when the filter content changes', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('alpha:one', { n: 1 });
    cache.set('beta:two', { n: 2 });

    let prefix = 'alpha:';
    let latest;
    const Probe = () => {
      const state = useBlazeQueryState({ prefix, limit: 10 });
      latest = state;
      return h('i', null, keysOf(state).join(','));
    };
    const tree = () => h(BlazeProvider, { cache }, h(Probe));

    const view = await render(tree());
    assert.deepEqual(keysOf(latest), ['alpha:one']);

    prefix = 'beta:';
    await view.rerender(tree());
    assert.deepEqual(keysOf(latest), ['beta:two'], 'the new filter reads in the same render');

    await view.unmount();
  });

  it('pages with loadMore and restarts at page one with refresh', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 4; i += 1) cache.set(`page:k${i}`, { n: i });

    let latest;
    const Probe = () => {
      const state = useBlazeQueryState({ prefix: 'page:', limit: 2 });
      latest = state;
      return h('i', null, keysOf(state).join(','));
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    const firstPage = keysOf(latest);
    assert.equal(firstPage.length, 2);
    assert.notEqual(latest.nextCursor, null, 'more matches follow');

    await act(async () => {
      latest.loadMore();
    });
    const secondPage = keysOf(latest);
    assert.equal(secondPage.length, 2);
    assert.notDeepEqual(secondPage, firstPage, 'loadMore follows nextCursor');
    assert.equal(latest.nextCursor, null, 'page three is the last');

    await act(async () => {
      latest.loadMore();
    });
    assert.deepEqual(keysOf(latest), secondPage, 'loadMore on the last page is a no-op');

    await act(async () => {
      latest.refresh();
    });
    assert.deepEqual(keysOf(latest), firstPage, 'refresh restarts from page one');

    await view.unmount();
  });

  it('honours a cursor the filter itself carried, and refresh strips it', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 5; i += 1) cache.set(`cursor:k${i}`, { n: i });

    let latest;
    const Probe = () => {
      const state = useBlazeQueryState({ prefix: 'cursor:', limit: 2, cursor: 'cursor:k3' });
      latest = state;
      return h('i', null, keysOf(state).join(','));
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.deepEqual(
      keysOf(latest),
      ['cursor:k4', 'cursor:k5'],
      'the carried cursor opens page two',
    );

    await act(async () => {
      latest.refresh();
    });
    assert.deepEqual(
      keysOf(latest),
      ['cursor:k1', 'cursor:k2'],
      'refresh overrides even a filter-supplied cursor',
    );

    await view.unmount();
  });

  it('throws core’s setup error at mount when indexes are off', async () => {
    const cache = await makeCache(); // indexes deliberately off
    const Probe = () => {
      useBlazeQueryState({ prefix: 'unindexed:', limit: 10 });
      return h('i', null, 'never');
    };

    const capture = {};
    await captureConsoleErrors(async () => {
      const view = await render(
        h(makeBoundary(capture), null, h(BlazeProvider, { cache }, h(Probe))),
      );
      await view.unmount();
    });

    assert.equal(
      capture.error?.message,
      SETUP_ERROR,
      'the hook throws core’s exact message — naming indexes: true — instead of rendering an empty page',
    );
  });

  it('still runs with an explicit fullScan when indexes are off', async () => {
    const cache = await makeCache();
    cache.set('scan:a', { n: 1 });
    cache.set('scan:b', { n: 2 });

    let latest;
    const Probe = () => {
      const state = useBlazeQueryState({ limit: 10, fullScan: true });
      latest = state;
      return h('i', null, `${state.status}:${state.items.length}`);
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(view.text(), 'ready:2');
    assert.equal(latest.error, undefined);
    await view.unmount();
  });

  it('runs queryAsync in tiered mode — from pending, holding the page while the next loads', async () => {
    const cache = await makeCache({ indexes: true });
    for (let i = 1; i <= 5; i += 1) cache.set(`disk:k${i}`, { n: i });

    const statuses = [];
    let latest;
    const Probe = () => {
      const state = useBlazeQueryState({ prefix: 'disk:', limit: 2 }, { tiered: true });
      statuses.push(state.status);
      latest = state;
      return h('i', null, keysOf(state).join(','));
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(statuses[0], 'pending', 'tiered mode opens on pending before its first fetch');
    const firstPage = keysOf(latest);
    assert.equal(firstPage.length, 2);
    assert.equal(latest.status, 'ready', 'and settles without an event — the hook fetched it');

    // The next page arrives asynchronously: until it does, the current one stays put.
    act(() => {
      latest.loadMore();
    });
    assert.equal(latest.status, 'ready');
    assert.deepEqual(keysOf(latest), firstPage, 'no flash of an empty page mid-fetch');

    await act(async () => {
      await tick();
    });
    const secondPage = keysOf(latest);
    assert.equal(secondPage.length, 2);
    assert.notDeepEqual(secondPage, firstPage, 'queryAsync delivered the next page');

    await view.unmount();
    assert.equal(multiplexerStats(cache).views, 0);
  });
});
