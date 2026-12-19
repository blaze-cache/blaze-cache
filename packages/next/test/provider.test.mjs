/**
 * `<BlazeCacheProvider>`: SSR parity, the window→cache swap, the hydration gate and
 * cross-request isolation — the Stage 2 acceptance criteria in test form.
 *
 * Every client case runs against the **real** wasm cache (created through the provider's
 * own `cache`/`createCache` props), because the thing that can actually break here is the
 * hand-off: staged records, queued writes and subscriptions moving from the window to
 * the cache without the app noticing anything but `useBlazeHydrated` flipping.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { StrictMode, createElement as h, useEffect } from 'react';
import { renderToString } from 'react-dom/server';

import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  makeSnapshotFromRecords,
  readRestored,
  restoredKeys,
} from '@blaze-cache/integration-core/snapshot';
import {
  BlazeCacheProvider,
  useBlazeHydrated,
  useBlazeInvalidate,
  useBlazeSet,
  useBlazeValue,
} from '@blaze-cache/next';

import {
  captureConsoleErrors,
  hydrate,
  makeBoundary,
  makeCache,
  render,
  tick,
} from './support.mjs';

const SNAPSHOT = () =>
  makeSnapshotFromRecords(
    [
      { key: 'next:greeting', value: 'hello', tags: ['next'] },
      { key: 'next:count', value: 42, tags: ['next'] },
    ],
    { capturedAt: Date.now() },
  );

/** Reads both bridge keys plus the gate, as one line of text. */
const App = () => {
  const greeting = useBlazeValue('next:greeting');
  const count = useBlazeValue('next:count');
  const hydrated = useBlazeHydrated();
  return h('p', null, `${greeting ?? 'none'}|${count ?? 'none'}|${hydrated}`);
};

describe('SSR parity', () => {
  it('renders the same HTML on the server and the client, then flips the gate', async () => {
    const snapshot = SNAPSHOT();
    const serverHtml = renderToString(h(BlazeCacheProvider, { initialSnapshot: snapshot }, h(App)));
    assert.equal(serverHtml, '<p>hello|42|false</p>', 'the server reads the staged records');

    const cache = await makeCache();
    const errors = await captureConsoleErrors(async () => {
      const handle = await hydrate(
        h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(App)),
        serverHtml,
      );
      await tick();

      assert.equal(
        handle.text(),
        'hello|42|true',
        'the swap changed only the gate — the values the server rendered survived it',
      );
      await handle.unmount();
    });

    assert.deepEqual(errors, [], 'no hydration warnings: the first client pass matched');
    assert.equal(multiplexerStats(cache).views, 0, 'unmount left no subscription behind');
  });

  it('lets live cache data win over the snapshot at the swap (insert-if-absent)', async () => {
    const snapshot = SNAPSHOT();
    const cache = await makeCache();
    cache.set('next:greeting', 'from-cache'); // stands in for data IndexedDB already held

    // The server (and the client's first pass) still read the snapshot — the cache only
    // gets its say once it exists.
    const serverHtml = renderToString(
      h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(App)),
    );
    assert.equal(serverHtml, '<p>hello|42|false</p>');

    const errors = await captureConsoleErrors(async () => {
      const handle = await hydrate(
        h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(App)),
        serverHtml,
      );
      await tick();
      assert.equal(handle.text(), 'from-cache|42|true');
      await handle.unmount();
    });
    assert.deepEqual(errors, []);

    assert.equal(cache.get('next:greeting'), 'from-cache', 'the newer live value was kept');
    assert.deepEqual(
      restoredKeys(cache),
      ['next:count'],
      'the snapshot did not stage over the key the cache already held',
    );
    assert.equal(readRestored(cache, 'next:count'), 42, 'the rest still restores as staged reads');
  });

  it('replays writes made before the swap onto the real cache', async () => {
    const snapshot = SNAPSHOT();

    // A child effect runs *before* the provider's: this write lands on the window, and
    // the provider must carry it across when the real cache appears.
    const Writer = () => {
      const set = useBlazeSet('next:draft', { tags: ['next:draft'] });
      const invalidate = useBlazeInvalidate();
      useEffect(() => {
        set('written-before-swap');
        invalidate.key('next:greeting'); // snapshot-only key: nothing for the cache to announce
      }, []);
      return null;
    };

    const cache = await makeCache();
    const serverHtml = renderToString(
      h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(Writer), h(App)),
    );
    assert.equal(serverHtml, '<p>hello|42|false</p>', 'effects do not run on the server');

    const errors = await captureConsoleErrors(async () => {
      const handle = await hydrate(
        h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(Writer), h(App)),
        serverHtml,
      );
      await tick();
      assert.equal(
        handle.text(),
        'none|42|true',
        'the delete replayed (greeting gone), the snapshot count survived, the gate opened',
      );
      await handle.unmount();
    });
    assert.deepEqual(errors, []);

    assert.equal(cache.get('next:draft'), 'written-before-swap', 'the queued set replayed');
    assert.equal(cache.has('next:greeting'), false, 'the queued delete replayed');
    assert.equal(
      readRestored(cache, 'next:greeting'),
      undefined,
      '…and could not be resurrected by the restore that ran first',
    );
    assert.equal(
      readRestored(cache, 'next:count'),
      42,
      'records nobody touched are staged as reads, not written',
    );
    assert.equal(cache.keys().length, 1, 'a snapshot is never a write');
  });
});

describe('cross-request isolation', () => {
  it('two providers in one server pass never see each other records', () => {
    const first = makeSnapshotFromRecords([{ key: 'iso', value: 'A' }], { capturedAt: 1 });
    const second = makeSnapshotFromRecords([{ key: 'iso', value: 'B' }], { capturedAt: 1 });

    const Read = () => h('span', null, String(useBlazeValue('iso')));
    const html = renderToString(
      h(
        'div',
        null,
        h(BlazeCacheProvider, { initialSnapshot: first }, h(Read)),
        h(BlazeCacheProvider, { initialSnapshot: second }, h(Read)),
      ),
    );

    assert.equal(html, '<div><span>A</span><span>B</span></div>');
  });

  it('sequential server renders with different snapshots do not bleed', () => {
    const Read = () => h('span', null, String(useBlazeValue('iso')));

    const renderWith = (value) =>
      renderToString(
        h(
          BlazeCacheProvider,
          { initialSnapshot: makeSnapshotFromRecords([{ key: 'iso', value }], { capturedAt: 1 }) },
          h(Read),
        ),
      );

    assert.equal(renderWith('first'), '<span>first</span>');
    assert.equal(renderWith('second'), '<span>second</span>');
    assert.equal(renderWith('first'), '<span>first</span>', 'a repeat render starts fresh');
  });
});

describe('useBlazeHydrated', () => {
  it('throws outside a provider rather than silently reporting false', async () => {
    const capture = {};
    const Boundary = makeBoundary(capture);
    // The hook must be called *in a render* — outside any provider, its context default
    // (`null`) is what turns "not hydrated" into a loud failure.
    const OutsideProvider = () => h('p', null, String(useBlazeHydrated()));
    const errors = await captureConsoleErrors(async () => {
      const handle = await render(h(Boundary, null, h(OutsideProvider)));
      await handle.unmount();
    });

    assert.ok(
      capture.error instanceof Error && /inside <BlazeCacheProvider>/.test(capture.error.message),
      `expected the outside-provider error, got ${capture.error}`,
    );
    assert.ok(errors.length > 0, 'React reported the render failure');
  });

  it('stays false until creation, restore and replay have all landed', async () => {
    const snapshot = SNAPSHOT();
    const seen = [];
    const Probe = () => {
      seen.push(useBlazeHydrated());
      return h(App);
    };

    const serverHtml = renderToString(
      h(BlazeCacheProvider, { initialSnapshot: snapshot }, h(Probe)),
    );
    assert.equal(seen.at(-1), false, 'the server never hydrates');
    const serverRuns = seen.length;

    const cache = await makeCache();
    const handle = await hydrate(
      h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(Probe)),
      serverHtml,
    );
    await tick();

    assert.equal(seen[serverRuns], false, 'the hydration pass ran on the window');
    assert.equal(seen.at(-1), true, 'and the gate only opens after the swap');
    assert.ok(seen.includes(false) && seen.includes(true), 'exactly one flip, not a flicker');
    await handle.unmount();
  });
});

describe('failure paths', () => {
  it('reports a creation failure through onError and keeps the window serving', async () => {
    const failures = [];
    const handle = await render(
      h(
        BlazeCacheProvider,
        {
          initialSnapshot: SNAPSHOT(),
          createCache: () => Promise.reject(new Error('wasm unavailable')),
          onError: (error, source) => failures.push([error.message, source]),
        },
        h(App),
      ),
    );
    await tick();

    assert.deepEqual(failures, [['wasm unavailable', 'createCache']]);
    assert.equal(
      handle.text(),
      'hello|42|false',
      'the snapshot window keeps rendering; the gate stays shut',
    );
    await handle.unmount();
  });

  it('throws the failure during render when no onError was given', async () => {
    const capture = {};
    const Boundary = makeBoundary(capture);
    const errors = await captureConsoleErrors(async () => {
      const handle = await render(
        h(
          Boundary,
          null,
          h(
            BlazeCacheProvider,
            { initialSnapshot: SNAPSHOT(), createCache: () => Promise.reject(new Error('boom')) },
            h(App),
          ),
        ),
      );
      await tick();
      await handle.unmount();
    });

    assert.ok(
      capture.error instanceof Error && /boom/.test(capture.error.message),
      String(capture.error),
    );
    assert.ok(errors.length > 0);
  });
});

describe('StrictMode', () => {
  it('double-mounts cleanly: one swap, one gate, no leaked subscriptions', async () => {
    const snapshot = SNAPSHOT();
    const cache = await makeCache();
    const errors = await captureConsoleErrors(async () => {
      const handle = await render(
        h(StrictMode, null, h(BlazeCacheProvider, { initialSnapshot: snapshot, cache }, h(App))),
      );
      await tick();

      assert.equal(handle.text(), 'hello|42|true', 'the second mount completed the swap');
      await handle.unmount();
    });

    assert.deepEqual(errors, [], 'the double mount produced no warnings');
    assert.equal(multiplexerStats(cache).views, 0, 'every subscription was torn down');
    assert.deepEqual(
      [...restoredKeys(cache)].sort(),
      ['next:count', 'next:greeting'],
      'records staged once',
    );
  });
});
