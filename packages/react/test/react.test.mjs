/**
 * The provider and the value hooks: context wiring, by-reference snapshots, the
 * hydration bridge, and StrictMode's exact listener accounting.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { StrictMode, act, createElement as h } from 'react';
import { renderToString } from 'react-dom/server';

import { instrumentCache, multiplexerStats } from '@blaze-cache/integration-core';
import { SNAPSHOT_VERSION, restoreSnapshot } from '@blaze-cache/integration-core/snapshot';
import { BlazeProvider, useBlazeCache, useBlazePeek, useBlazeValue } from '@blaze-cache/react';

import {
  captureConsoleErrors,
  hydrate,
  makeBoundary,
  makeCache,
  obj,
  render,
  tick,
  wasmBytes,
} from './support.mjs';

const stage = (key, value) => ({
  version: SNAPSHOT_VERSION,
  capturedAt: Date.now(),
  records: [{ key, value }],
});

describe('BlazeProvider', () => {
  it('supplies its cache to every hook beneath it', async () => {
    const cache = await makeCache();
    cache.set('react:ctx', obj('here'));

    let seen;
    const Probe = () => {
      seen = useBlazeCache().cache;
      return h('i', null, 'ok');
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(seen, cache, 'the very instance the provider was handed');
    assert.equal(view.text(), 'ok');
    await view.unmount();
  });

  it('throws a config error when given neither a cache nor createCache', async () => {
    const capture = {};
    await captureConsoleErrors(async () => {
      const view = await render(
        h(makeBoundary(capture), null, h(BlazeProvider, null, h('i', null, 'child'))),
      );
      await view.unmount();
    });
    assert.match(String(capture.error), /needs either a `cache` instance or a `createCache`/);
  });

  it('throws from useBlazeCache when rendered with no provider above', async () => {
    const capture = {};
    const Orphan = () => {
      useBlazeCache();
      return h('i', null, 'never');
    };
    await captureConsoleErrors(async () => {
      const view = await render(h(makeBoundary(capture), null, h(Orphan)));
      await view.unmount();
    });
    assert.match(String(capture.error), /inside <BlazeProvider>/);
  });

  it('creates a cache once on mount, behind the fallback', async () => {
    let calls = 0;
    let release;
    const built = await makeCache();
    const factory = () => {
      calls += 1;
      // Held open so the fallback pass is observable instead of a microtask blur.
      return new Promise((resolve) => {
        release = () => resolve(built);
      });
    };

    const Child = () => {
      const { cache } = useBlazeCache();
      return h('i', null, cache ? 'ready' : 'no cache');
    };

    const tree = () =>
      h(BlazeProvider, { createCache: factory, fallback: h('i', null, 'loading') }, h(Child));

    const view = await render(tree());
    assert.equal(view.text(), 'loading', 'the fallback renders while creation is pending');
    assert.equal(calls, 1);

    await act(async () => {
      release();
      await tick(10);
    });
    assert.equal(view.text(), 'ready', 'children appear once the cache exists');
    assert.equal(calls, 1, 'creation runs once — a re-render must not orphan subscriptions');

    await view.rerender(tree());
    assert.equal(calls, 1, 'still once, even through a re-render');
    await view.unmount();
  });

  it('builds from an options object through the deferred core import', async () => {
    const view = await render(
      h(
        BlazeProvider,
        { createCache: { wasm: wasmBytes, persistence: false }, fallback: h('i', null, 'loading') },
        h('i', null, 'ready'),
      ),
    );
    // The import + creation settle inside the mount's own `act`, so only the end state is
    // observable here; the fallback pass itself is covered by the factory test above.
    assert.equal(view.text(), 'ready');
    await view.unmount();
  });

  it('routes a creation failure to onError with source createCache', async () => {
    const seen = {};
    const view = await render(
      h(
        BlazeProvider,
        {
          createCache: () => Promise.reject(new Error('wasm unavailable')),
          onError: (error, source) => {
            seen.error = error;
            seen.source = source;
          },
          fallback: h('i', null, 'loading'),
        },
        h('i', null, 'ready'),
      ),
    );
    await act(async () => {
      await tick(10);
    });
    assert.equal(seen.error?.message, 'wasm unavailable');
    assert.equal(seen.source, 'createCache');
    assert.equal(view.text(), 'loading', 'without onError the failure would throw instead');
    await view.unmount();
  });

  it('throws a creation failure during render when no onError was supplied', async () => {
    const capture = {};
    await captureConsoleErrors(async () => {
      const view = await render(
        h(
          makeBoundary(capture),
          null,
          h(
            BlazeProvider,
            { createCache: () => Promise.reject(new Error('wasm unavailable')) },
            h('i', null, 'ready'),
          ),
        ),
      );
      await act(async () => {
        await tick(10);
      });
      await view.unmount();
    });
    assert.match(String(capture.error), /wasm unavailable/);
  });
});

describe('useBlazeValue', () => {
  it('re-renders on a write and hands the component the cache’s own object', async () => {
    const cache = await makeCache();
    const key = 'react:identity';
    const seen = [];
    const Consumer = () => {
      const value = useBlazeValue(key);
      seen.push(value);
      return h('i', null, value?.label ?? '-');
    };

    const view = await render(h(BlazeProvider, { cache }, h(Consumer)));
    assert.equal(view.text(), '-');

    const written = { label: 'live' };
    await act(async () => {
      cache.set(key, written);
    });
    assert.equal(view.text(), 'live');
    assert.equal(seen.at(-1), written, 'by reference — never a clone or a proxy');

    const rendersBefore = seen.length;
    await act(async () => {
      cache.set(key, written); // the same reference again
    });
    assert.equal(seen.length, rendersBefore, 'an unchanged reference must not re-render');

    await view.unmount();
  });

  it('starts undefined for a missing key and fills in when a write lands', async () => {
    const cache = await makeCache();
    const key = 'react:late';
    const Consumer = () => {
      const value = useBlazeValue(key);
      return h('i', null, value?.label ?? 'empty');
    };

    const view = await render(h(BlazeProvider, { cache }, h(Consumer)));
    assert.equal(view.text(), 'empty');

    await act(async () => {
      cache.set(key, { label: 'arrived' });
    });
    assert.equal(view.text(), 'arrived');
    await view.unmount();
  });

  it('keeps one subscription across rerenders even with inline options', async () => {
    const cache = await makeCache();
    const key = 'react:stable';
    cache.set(key, { label: 'a' });

    const probe = instrumentCache(cache);
    const errors = [];
    const Consumer = () => {
      // Fresh object every render — the very thing that must not re-subscribe.
      const value = useBlazeValue(key, { onError: (error) => errors.push(error), throttleMs: 0 });
      return h('i', null, value?.label ?? '-');
    };

    const tree = () => h(BlazeProvider, { cache }, h(Consumer));
    const view = await render(tree());
    const registrationsAfterMount = probe.registrations();

    for (const label of ['b', 'c', 'd']) {
      await act(async () => {
        cache.set(key, { label });
      });
      await view.rerender(tree());
      assert.equal(view.text(), label);
    }

    assert.equal(
      probe.registrations(),
      registrationsAfterMount,
      'rerenders must not tear down and re-create the subscription',
    );
    assert.equal(multiplexerStats(cache).views, 1);
    await view.unmount();
    assert.equal(multiplexerStats(cache).views, 0);
  });
});

describe('useBlazePeek', () => {
  it('reads the cache without ever subscribing', async () => {
    const cache = await makeCache();
    const key = 'react:peek';
    cache.set(key, { label: 'first' });

    let renders = 0;
    const Consumer = () => {
      renders += 1;
      const value = useBlazePeek(key);
      return h('i', null, value?.label ?? '-');
    };

    const view = await render(h(BlazeProvider, { cache }, h(Consumer)));
    assert.equal(view.text(), 'first');
    const rendersAfterMount = renders;

    await act(async () => {
      cache.set(key, { label: 'second' });
    });
    await tick();
    assert.equal(renders, rendersAfterMount, 'a peek must not re-render anybody');
    assert.equal(view.text(), 'first', 'and so it does not notice the change either');
    assert.equal(cache.peek(key).label, 'second', 'the cache itself did move');
    assert.equal(multiplexerStats(cache).views, 0);

    await view.unmount();
  });
});

describe('StrictMode', () => {
  it('shares one wildcard listener across providers and drops it on unmount', async () => {
    const cache = await makeCache();
    const key = 'react:shared';
    cache.set(key, { label: 'shared' });

    const probe = instrumentCache(cache);
    assert.equal(probe.count(), 0);

    const Consumer = () => {
      const value = useBlazeValue(key);
      return h('i', null, value?.label ?? '-');
    };

    const view = await render(
      h(
        StrictMode,
        null,
        h(BlazeProvider, { cache }, h(Consumer), h(Consumer)),
        h(BlazeProvider, { cache }, h(Consumer), h(Consumer), h(Consumer)),
      ),
    );

    assert.equal(view.text(), 'sharedsharedsharedsharedshared');
    assert.equal(multiplexerStats(cache).views, 5, 'one view per hook, both providers together');
    assert.equal(probe.count(), 1, 'but exactly one wildcard listener on the cache');
    assert.ok(probe.registrations() >= 1);

    await view.unmount();
    assert.equal(multiplexerStats(cache).views, 0, 'every subscription torn down');
    assert.equal(probe.count(), 0, 'the last unmount restores the cache’s listener state');
  });
});

describe('hydration', () => {
  it('matches the server pass from the overlay, then converges to live data', async () => {
    const key = 'react:hydrate';
    const staged = { label: 'server' };
    const live = { label: 'client' };
    const snapshot = stage(key, staged);

    const serverCache = await makeCache();
    restoreSnapshot(serverCache, snapshot);
    const ui = (cache) => h(BlazeProvider, { cache }, h(Label, { cacheKey: key }));

    // Server render: the overlay is all it has ever seen.
    const html = renderToString(ui(serverCache));
    assert.match(html, /server/);

    // First client pass reads the *same* overlay — identical reference, no mismatch.
    const clientCache = await makeCache();
    restoreSnapshot(clientCache, snapshot);
    const errors = await captureConsoleErrors(async () => {
      const view = await hydrate(ui(clientCache), html);
      assert.equal(view.text(), 'server', 'the hydration pass renders the staged value');

      await act(async () => {
        await tick();
      });
      assert.equal(
        view.text(),
        'server',
        'cache-first reads still agree: nothing has written the key yet',
      );

      await act(async () => {
        clientCache.set(key, live);
      });
      assert.equal(view.text(), 'client', 'post-hydration, live data takes over');
      await view.unmount();
    });

    assert.deepEqual(
      errors,
      [],
      'no hydration mismatch: getServerSnapshot and the first client pass agreed',
    );
  });

  it('never reads the live cache during the server pass', async () => {
    const key = 'react:server-skew';
    const serverCache = await makeCache();
    serverCache.set(key, { label: 'client' }); // live data the server must NOT paint
    restoreSnapshot(serverCache, stage(key, { label: 'server' }));

    const html = renderToString(
      h(BlazeProvider, { cache: serverCache }, h(Label, { cacheKey: key })),
    );
    assert.ok(
      !html.includes('client'),
      `getServerSnapshot must read the restored overlay, never the live cache — got: ${html}`,
    );
  });
});

function Label({ cacheKey }) {
  const value = useBlazeValue(cacheKey);
  return h('i', null, value?.label ?? '-');
}
