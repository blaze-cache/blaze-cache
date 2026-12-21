/**
 * The plugin and the value/tag composables: injection, by-reference reads, coalescing,
 * the in-place-mutation escape hatch, exact teardown on scope disposal, and the three
 * failure modes `useBlaze()` names (no plugin, still creating, creation failed).
 *
 * Import order matters: `./support.mjs` first, because it installs the happy-dom window
 * before anything pulls in `vue` (whose runtime captures `document` at module scope).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  captureConsoleErrors,
  captureConsoleWarnings,
  EMPTY_STATS,
  makeCache,
  mount,
  mountAsync,
  mountCapturing,
  obj,
  tick,
  wasmBytes,
} from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';
import { createApp, h, watch } from 'vue';
import { createBlazePlugin, trigger, useBlaze, useBlazeTag, useBlazeValue } from '@blaze-cache/vue';

describe('createBlazePlugin', () => {
  it('supplies the same cache to every component beneath the app', async () => {
    const cache = await makeCache();
    const container = document.createElement('div');
    document.body.appendChild(container);

    let parent;
    let child;
    const Child = {
      setup() {
        child = useBlaze();
        return () => h('i');
      },
    };
    const app = createApp({
      setup() {
        parent = useBlaze();
        return () => h(Child);
      },
    });
    app.use(createBlazePlugin(cache));
    app.mount(container);

    assert.equal(parent, cache, 'the component under the app sees the installed cache');
    assert.equal(child, cache, 'and so does its child — one provide, every descendant');

    app.unmount();
    container.remove();
  });

  it('resolves `ready` with the cache immediately for a ready-made source', async () => {
    const cache = await makeCache();
    assert.equal(await createBlazePlugin(cache).ready, cache);
  });

  it('creates the cache from options through the deferred core import', async () => {
    const handle = await mountAsync({ wasm: wasmBytes, persistence: false }, () => ({
      cache: useBlaze(),
    }));
    handle.ctx.cache.set('vue:plugin:options', obj('made'));
    assert.equal(handle.ctx.cache.peek('vue:plugin:options').value, 'made');
    handle.unmount();
  });

  it('creates the cache from a factory', async () => {
    const handle = await mountAsync(
      () => makeCache(),
      () => ({ cache: useBlaze() }),
    );
    assert.equal(typeof handle.ctx.cache.keys, 'function');
    handle.unmount();
  });

  it('rethrows the original creation failure and reports it once', async () => {
    const boom = new Error('could not start the cache');
    const reported = [];
    const plugin = createBlazePlugin(() => Promise.reject(boom), {
      onError: (error, source) => reported.push({ error, source }),
    });
    await assert.rejects(plugin.ready, /could not start the cache/);
    assert.equal(reported.length, 1);
    assert.equal(reported[0].error, boom);
    assert.equal(reported[0].source, 'createCache');

    // The composable rethrows the *original* error, not a stand-in.
    const handle = mountCapturing(() => ({ cache: useBlaze() }), { pluginInstance: plugin });
    assert.equal(handle.errors.length, 1);
    assert.equal(handle.errors[0], boom);
    handle.unmount();
  });

  it('reports a creation failure to `console.error` when no onError was given', async () => {
    const captured = await captureConsoleErrors(async () => {
      const plugin = createBlazePlugin(() => Promise.reject(new Error('nope')));
      await assert.rejects(plugin.ready, /nope/);
    });
    assert.equal(captured.length, 1);
    assert.match(captured[0], /createCache failed/);
  });

  it('throws while creation is still in flight, naming `ready`', async () => {
    const never = new Promise(() => {});
    const handle = mountCapturing(() => ({ cache: useBlaze() }), {
      pluginInstance: createBlazePlugin(() => never),
    });
    assert.equal(handle.errors.length, 1);
    assert.match(handle.errors[0].message, /still creating/);
    assert.match(handle.errors[0].message, /ready/);
    handle.unmount();
  });

  it('throws an actionable error for a composable outside the plugin', async () => {
    const handle = mountCapturing(() => ({ cache: useBlaze() }), { plugin: false });
    assert.equal(handle.errors.length, 1);
    assert.match(handle.errors[0].message, /createBlazePlugin/);
    handle.unmount();
  });
});

describe('useBlazeValue', () => {
  it('hands back the cache’s live reference and follows writes', async () => {
    const cache = await makeCache();
    const seed = obj('live');
    cache.set('vue:value', seed);

    const handle = mount(cache, () => ({ value: useBlazeValue('vue:value') }));
    assert.equal(handle.ctx.value.value, seed, 'the cache’s own reference — never a copy');

    cache.set('vue:value', obj('next'));
    await tick();
    assert.equal(handle.ctx.value.value.value, 'next');

    handle.unmount();
  });

  it('keeps its identity across an unrelated write', async () => {
    const cache = await makeCache();
    const seed = obj('stable');
    cache.set('vue:value:stable', seed);

    const handle = mount(cache, () => ({ value: useBlazeValue('vue:value:stable') }));
    const before = handle.ctx.value.value;

    cache.set('vue:value:other', obj('unrelated'));
    await tick();
    assert.equal(handle.ctx.value.value, before, 'a write to another key left it alone');

    handle.unmount();
  });

  it('coalesces a synchronous burst into one update', async () => {
    const cache = await makeCache();
    cache.set('vue:value:burst', { n: 0 });

    let updates = 0;
    const handle = mount(cache, () => {
      const value = useBlazeValue('vue:value:burst');
      watch(
        value,
        () => {
          updates += 1;
        },
        { flush: 'sync' },
      );
      return { value };
    });
    assert.equal(updates, 0, 'the seed was read, not delivered');

    for (let i = 1; i <= 10; i += 1) cache.set('vue:value:burst', { n: i });
    assert.equal(updates, 0, 'the burst is batched into a microtask, not delivered inline');
    await tick();
    assert.equal(updates, 1, 'ten rapid writes produced exactly one update');
    assert.equal(handle.ctx.value.value.n, 10, 'and it carries the latest value');

    handle.unmount();
  });

  it('stays silent on in-place mutation until `trigger()` says otherwise', async () => {
    const cache = await makeCache();
    const seed = { done: false };
    cache.set('vue:value:inplace', seed);

    let updates = 0;
    const handle = mount(cache, () => {
      const value = useBlazeValue('vue:value:inplace');
      watch(
        value,
        () => {
          updates += 1;
        },
        { flush: 'sync' },
      );
      return { value };
    });

    seed.done = true;
    assert.equal(updates, 0, 'in-place mutation is invisible to a shallowRef — by design');

    trigger(handle.ctx.value);
    assert.equal(updates, 1, 'trigger() forces exactly one notification');
    assert.equal(handle.ctx.value.value, seed, 'still the same reference');
    assert.equal(handle.ctx.value.value.done, true);

    handle.unmount();
  });

  it('dies with its scope: unmount leaves zero listeners behind', async () => {
    const cache = await makeCache();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);

    const handle = mount(cache, () => ({
      a: useBlazeValue('vue:scope:a'),
      b: useBlazeValue('vue:scope:b'),
      tags: useBlazeTag('vue:scope'),
    }));

    const mounted = multiplexerStats(cache);
    assert.equal(mounted.views, 3, 'one view per composable');
    assert.equal(mounted.attached, true, 'one shared wildcard listener under them all');

    handle.unmount();
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'every subscription died with its effect scope',
    );
  });

  it('warns instead of leaking when used outside any effect scope', async () => {
    const cache = await makeCache();
    cache.set('vue:value:ctx', obj('here'));

    const app = createApp({ render: () => h('i') });
    app.use(createBlazePlugin(cache));

    const warnings = await captureConsoleWarnings(async () => {
      // A legitimate imperative read — but there is no scope to tie cleanup to.
      app.runWithContext(() => useBlazeValue('vue:value:ctx'));
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /outside an effect scope/);
    // Nothing was mounted (runWithContext does not mount), so nothing to unmount.
  });
});

describe('useBlazeTag', () => {
  it('tracks the tag’s key set live, membership-stably', async () => {
    const cache = await makeCache();
    cache.set('vue:tag:a', obj(1), { tags: ['vue:tagged'] });

    const handle = mount(cache, () => ({ keys: useBlazeTag('vue:tagged') }));
    assert.deepEqual([...handle.ctx.keys.value], ['vue:tag:a']);

    cache.set('vue:tag:b', obj(2), { tags: ['vue:tagged'] });
    await tick();
    assert.deepEqual([...handle.ctx.keys.value].sort(), ['vue:tag:a', 'vue:tag:b']);

    const stable = handle.ctx.keys.value;
    cache.set('vue:tag:a', obj(3), { tags: ['vue:tagged'] }); // same membership
    await tick();
    assert.equal(handle.ctx.keys.value, stable, 'unchanged membership keeps the array identity');

    handle.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });
});
