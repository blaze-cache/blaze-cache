/**
 * Concurrent transitions and StrictMode: what the listener accounting looks like while a
 * transition is suspended mid-key-move, and what it must be after the last unmount —
 * zero views, zero async holders, zero wildcard listeners.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { StrictMode, Suspense, act, createElement as h, startTransition, useState } from 'react';

import { instrumentCache, multiplexerStats } from '@blaze-cache/integration-core';

import { BlazeProvider, useBlazeAsyncValue, useBlazeValue } from '@blaze-cache/react';

import { makeBoundary, makeCache, render, tick } from './support.mjs';

/** A promise whose settle the test controls. */
function deferred() {
  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle };
}

describe('transitions', () => {
  it('swaps one view per key move and drops the last one on unmount', async () => {
    const cache = await makeCache();
    const keys = ['trans:a', 'trans:b', 'trans:c'];
    for (const key of keys) cache.set(key, { v: key.slice(-1) });

    const probe = instrumentCache(cache);
    let move;
    const Probe = () => {
      const [key, setKey] = useState(keys[0]);
      move = setKey;
      const value = useBlazeValue(key);
      return h('i', null, `${key}:${value?.v ?? '-'}`);
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(view.text(), 'trans:a:a');
    assert.equal(multiplexerStats(cache).views, 1);

    for (const key of keys.slice(1)) {
      await act(async () => {
        startTransition(() => move(key));
        await tick();
      });
      assert.equal(view.text(), `${key}:${key.slice(-1)}`, `the transition landed on ${key}`);
      assert.equal(
        multiplexerStats(cache).views,
        1,
        'the previous key’s view was swapped out, not stacked',
      );
      assert.equal(probe.count(), 1, 'still exactly one wildcard listener');
    }

    await view.unmount();
    assert.deepEqual(
      multiplexerStats(cache),
      { views: 0, asyncKeys: 0, watchedTags: 0, attached: false },
      'the last unmount restores the cache’s listener state',
    );
    assert.equal(probe.count(), 0);
  });

  it('holds the old value while a suspended transition loads the next key', async () => {
    const cache = await makeCache();
    cache.set('trans:sus:a', { v: 'a' });
    const gate = deferred();
    let loads = 0;
    const load = (key) => {
      loads += 1;
      return gate.promise.then((value) => {
        cache.set(key, value); // the realistic loader: fetch, then make it resident
        return value;
      });
    };

    const probe = instrumentCache(cache);
    let move;
    const Probe = () => {
      const [key, setKey] = useState('trans:sus:a');
      move = setKey;
      const state = useBlazeAsyncValue(key, { load, suspense: true });
      return h('i', null, `${state.status}:${state.value?.v ?? '-'}`);
    };
    const capture = {};
    const tree = () =>
      h(
        makeBoundary(capture),
        null,
        h(Suspense, { fallback: h('i', null, 'loading') }, h(BlazeProvider, { cache }, h(Probe))),
      );

    const view = await render(tree());
    assert.equal(view.text(), 'ready:a', 'the resident value renders without a load');
    assert.equal(loads, 0);
    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'one async holder for the mounted key');
    assert.equal(multiplexerStats(cache).views, 0, 'async holders are not value views');

    // Move to a key that is not in memory: the transition suspends instead of flashing
    // a fallback, and the load is kicked by the render that suspended (no effects yet).
    await act(async () => {
      startTransition(() => move('trans:sus:b'));
      await tick();
    });
    assert.equal(view.text(), 'ready:a', 'the previous value stays on screen throughout');
    assert.equal(loads, 1, 'the suspended render started the next key’s load');
    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'the committed key still holds its holder');

    await act(async () => {
      gate.resolve({ v: 'b' });
      await tick();
    });
    assert.equal(capture.error, undefined);
    assert.equal(view.text(), 'ready:b', 'the transition completed on the loaded value');
    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'and swapped to the new key’s holder');

    await view.unmount();
    assert.equal(multiplexerStats(cache).views, 0);
    assert.equal(multiplexerStats(cache).asyncKeys, 0, 'the async holder died with the hook');
    assert.equal(probe.count(), 0, 'no wildcard listener survived');
  });
});

describe('StrictMode + Suspense', () => {
  it('shares one load across the double render and leaves zero listeners', async () => {
    const cache = await makeCache();
    const gate = deferred();
    let loads = 0;
    const load = (key) => {
      loads += 1;
      return gate.promise.then((value) => {
        cache.set(key, value);
        return value;
      });
    };

    const probe = instrumentCache(cache);
    const Probe = () => {
      const state = useBlazeAsyncValue('trans:sm', { load, suspense: true });
      return h('i', null, `${state.status}:${state.value?.v ?? '-'}`);
    };
    const capture = {};
    const tree = () =>
      h(
        makeBoundary(capture),
        null,
        h(
          Suspense,
          { fallback: h('i', null, 'loading') },
          h(StrictMode, null, h(BlazeProvider, { cache }, h(Probe))),
        ),
      );

    const view = await render(tree());
    assert.equal(view.text(), 'loading');
    assert.equal(loads, 1, 'StrictMode’s double render shares the one episode, not two loads');

    await act(async () => {
      gate.resolve({ v: 1 });
      await tick();
    });
    assert.equal(capture.error, undefined, 'nothing escaped the boundary');
    assert.equal(view.text(), 'ready:1');
    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'exactly one holder for the key');
    assert.equal(probe.count(), 1, 'exactly one wildcard listener');

    await view.unmount();
    assert.deepEqual(
      multiplexerStats(cache),
      { views: 0, asyncKeys: 0, watchedTags: 0, attached: false },
      'StrictMode’s double unmount leaves nothing behind',
    );
    assert.equal(probe.count(), 0);
  });
});
