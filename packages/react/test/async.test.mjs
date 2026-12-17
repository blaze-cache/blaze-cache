/**
 * `useBlazeAsyncValue`: the shared pending/ready/error state, one holder load per key,
 * render-phase re-seeding on a key swap, and the Suspense path on React 18/19 alike.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Suspense, act, createElement as h } from 'react';

import { multiplexerStats } from '@blaze-cache/integration-core';
import { BlazeProvider, useBlazeAsyncValue } from '@blaze-cache/react';

import { makeBoundary, makeCache, render, tick } from './support.mjs';

/** A promise whose settle the test controls. */
function deferred() {
  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle };
}

const line = (state) => `${state.status}:${state.value?.v ?? '-'}`;

describe('useBlazeAsyncValue', () => {
  it('shows a memory value immediately and never loads it', async () => {
    const cache = await makeCache();
    cache.set('async:hot', { v: 1 });

    let loads = 0;
    let latest;
    const Probe = () => {
      const state = useBlazeAsyncValue('async:hot', {
        load: () => {
          loads += 1;
          return undefined;
        },
      });
      latest = state;
      return h('i', null, line(state));
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(view.text(), 'ready:1', 'by reference, straight from memory');
    assert.equal(loads, 0, 'a value already in memory is never sent to the loader');
    assert.equal(latest.stale, undefined);
    await view.unmount();
    assert.equal(multiplexerStats(cache).asyncKeys, 0);
  });

  it('starts pending, runs the loader once and settles to ready', async () => {
    const cache = await makeCache();
    const gate = deferred();
    let loads = 0;

    let latest;
    const Probe = () => {
      const state = useBlazeAsyncValue('async:cold', {
        load: (key) => {
          loads += 1;
          assert.equal(key, 'async:cold');
          return gate.promise;
        },
      });
      latest = state;
      return h('i', null, line(state));
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(view.text(), 'pending:-');
    assert.equal(loads, 1, 'the holder loads once on subscribe');

    await act(async () => {
      gate.resolve({ v: 2 });
      await tick();
    });
    assert.equal(view.text(), 'ready:2');
    assert.equal(latest.status, 'ready');
    await view.unmount();
    assert.equal(multiplexerStats(cache).asyncKeys, 0, 'the holder dies with its last listener');
  });

  it('shares one holder and one load across components watching the same key', async () => {
    const cache = await makeCache();
    const gate = deferred();
    let loads = 0;
    const load = () => {
      loads += 1;
      return gate.promise;
    };

    const Probe = () => {
      const state = useBlazeAsyncValue('async:shared', { load });
      return h('i', null, line(state));
    };

    const view = await render(
      h(BlazeProvider, { cache }, h('div', null, h(Probe), h(Probe), h(Probe))),
    );
    assert.equal(loads, 1, 'three mounts, one in-flight load');
    assert.equal(multiplexerStats(cache).asyncKeys, 1);

    await act(async () => {
      gate.resolve({ v: 3 });
      await tick();
    });
    assert.equal(view.text(), 'ready:3ready:3ready:3', 'all three converge on the same state');

    await view.unmount();
    assert.equal(multiplexerStats(cache).asyncKeys, 0);
  });

  it('re-seeds in the render that asks for a different key', async () => {
    const cache = await makeCache();
    cache.set('async:a', { v: 'a' });
    const gate = deferred();

    let watch = 'async:a';
    let latest;
    const Probe = () => {
      const state = useBlazeAsyncValue(watch, { load: () => gate.promise });
      latest = state;
      return h('i', null, line(state));
    };
    const tree = () => h(BlazeProvider, { cache }, h(Probe));

    const view = await render(tree());
    assert.equal(view.text(), 'ready:a');

    watch = 'async:b';
    await view.rerender(tree());
    assert.equal(latest.status, 'pending', 'the new key’s state, not the old key’s value');

    await act(async () => {
      gate.resolve({ v: 'b' });
      await tick();
    });
    assert.equal(view.text(), 'ready:b');
    await view.unmount();
  });

  it('surfaces a rejected load as an error state instead of throwing', async () => {
    const cache = await makeCache();
    const failure = new Error('disk offline');

    let latest;
    const Probe = () => {
      const state = useBlazeAsyncValue('async:broken', { load: () => Promise.reject(failure) });
      latest = state;
      return h('i', null, line(state));
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    await act(async () => {
      await tick();
    });
    assert.equal(latest.status, 'error');
    assert.equal(latest.error, failure);
    assert.equal(view.text(), 'error:-');
    await view.unmount();
  });
});

describe('useBlazeAsyncValue + Suspense', () => {
  /** Error boundary outside, Suspense inside — the two handle different failures. */
  const stage = (cache, capture, child) =>
    h(
      makeBoundary(capture),
      null,
      h(
        Suspense,
        { fallback: h('i', null, 'loading') },
        h(BlazeProvider, { cache }, h('div', null, child)),
      ),
    );

  it('throws the first load to the boundary, then renders the value', async () => {
    const cache = await makeCache();
    const gate = deferred();
    let loads = 0;
    const load = (key) => {
      loads += 1;
      // The realistic loader: fetch, then make the value resident.
      return gate.promise.then((value) => {
        cache.set(key, value);
        return value;
      });
    };

    const Probe = () => {
      const state = useBlazeAsyncValue('async:sus', { load, suspense: true });
      return h('i', null, line(state));
    };
    const capture = {};
    const tree = () => stage(cache, capture, h(Probe));

    const view = await render(tree());
    assert.equal(view.text(), 'loading', 'the boundary owns the wait');
    assert.equal(loads, 1, 'kicked during render — a suspended component never runs effects');

    await act(async () => {
      gate.resolve({ v: 7 });
      await tick();
    });
    assert.equal(capture.error, undefined, 'no error escaped the boundary');
    assert.equal(view.text(), 'ready:7');
    assert.equal(loads, 1, 'the value was resident by the time the effect subscribed');
    await view.unmount();
    assert.equal(multiplexerStats(cache).asyncKeys, 0);
  });

  it('renders pending rather than suspending forever when the load finds nothing', async () => {
    const cache = await makeCache();
    const gate = deferred();
    let loads = 0;
    const load = () => {
      loads += 1;
      return gate.promise;
    };

    const Probe = () => {
      const state = useBlazeAsyncValue('async:absent', { load, suspense: true });
      return h('i', null, line(state));
    };
    const capture = {};
    const tree = () => stage(cache, capture, h(Probe));

    const view = await render(tree());
    assert.equal(view.text(), 'loading');

    await act(async () => {
      gate.resolve(undefined);
      await tick();
    });
    assert.equal(view.text(), 'pending:-', 'one attempt per episode — no retry loop');
    assert.ok(loads <= 2, `expected at most the render kick plus one holder load, saw ${loads}`);
    assert.equal(capture.error, undefined);
    await view.unmount();
  });

  it('suspends again after an invalidation clears the value', async () => {
    const cache = await makeCache();
    cache.set('async:re', { v: 1 });
    const gate = deferred();
    let loads = 0;
    const load = (key) => {
      loads += 1;
      return gate.promise.then((value) => {
        cache.set(key, value);
        return value;
      });
    };

    const Probe = () => {
      const state = useBlazeAsyncValue('async:re', { load, suspense: true });
      return h('i', null, line(state));
    };
    const capture = {};
    const tree = () => stage(cache, capture, h(Probe));

    const view = await render(tree());
    assert.equal(view.text(), 'ready:1', 'resident values never suspend');

    await act(async () => {
      cache.delete('async:re');
    });
    // React keeps the previous subtree in the DOM (hidden) beside the fallback, so the
    // text reads "ready:1loading" until the retry lands.
    assert.ok(
      view.text().includes('loading'),
      `the cleared value suspends the tree again — got ${JSON.stringify(view.text())}`,
    );
    // The holder loads the instant the delete makes the state pending; the suspending
    // render must *join* that load, not start a second one for the same key.
    assert.equal(loads, 1, 'one invalidation, one load');

    await act(async () => {
      gate.resolve({ v: 8 });
      await tick();
    });
    assert.equal(view.text(), 'ready:8');
    assert.equal(loads, 1, 'and the retry re-uses it rather than re-fetching');
    assert.equal(capture.error, undefined);
    await view.unmount();
    assert.equal(multiplexerStats(cache).asyncKeys, 0);
  });
});
