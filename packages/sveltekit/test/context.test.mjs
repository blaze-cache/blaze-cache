/**
 * The client half of the layout hand-off, under `--conditions=browser` (the package's
 * `test` script selects it): `mount` and the client `setContext` exist only in Svelte's
 * browser build — production SvelteKit ships them as a separate bundle, and this suite
 * mirrors that split by running `test/ssr.mjs` in its own, server-condition process.
 *
 * The parity assertion is this package's reason to exist: the first client pass must
 * paint exactly what the server painted — the same literal `test/ssr.mjs` asserts, so
 * the two renders are equal through one shared expectation, one component source
 * compiled twice. Then the navigation contract: `restore()` carries a client-side
 * navigation's records forward, idempotently, without ever regressing a local write.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { multiplexerStats } from '@blaze-cache/integration-core';
import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';
import { setBlazeKitContext } from '@blaze-cache/sveltekit';

import {
  EMPTY_STATS,
  LAYOUT_PROBE,
  compileView,
  makeCache,
  makeSnapshot,
  mountView,
  tick,
} from './support.mjs';

/** The same probe source the server half renders — compiled for the client target. */
const ClientProbe = await compileView('probe-client', LAYOUT_PROBE);

describe('the browser context', () => {
  it('paints the first client pass exactly what the server painted', async () => {
    const cache = await makeCache();
    const box = {};
    const mounted = mountView(ClientProbe, {
      browser: true,
      cache,
      snapshot: makeSnapshot(),
      key: 'sveltekit:todos',
      box,
    });
    await tick();

    assert.equal(
      mounted.text(),
      'one|two',
      "the client's very first pass must match the SSR render asserted in test/ssr.mjs",
    );
    assert.equal(box.blaze.cache, cache, 'the browser context serves the real cache');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'teardown leaves no views');
  });

  it('throws before touching the context when browser is true without a cache', () => {
    assert.throws(
      () => setBlazeKitContext({ browser: true }),
      { name: 'Error', message: /createBlazeKitCache/ },
      'the failure names the fix at initialisation, not at first read',
    );
  });

  it('stages the snapshot without clobbering a value the cache already holds', async () => {
    const cache = await makeCache();
    const live = [{ id: 7, text: 'live' }];
    cache.set('sveltekit:todos', live);

    const box = {};
    const mounted = mountView(ClientProbe, {
      browser: true,
      cache,
      snapshot: makeSnapshot(),
      key: 'sveltekit:todos',
      box,
    });
    await tick();

    assert.equal(mounted.text(), 'live', 'live data beats a rendered snapshot');
    assert.equal(cache.peek('sveltekit:todos'), live, 'by reference — not a staged copy');

    await mounted.unmount();
  });
});

describe('restore() for client-side navigations', () => {
  it("hands the next reader the navigation's records", async () => {
    const cache = await makeCache();
    const box = {};
    const first = mountView(ClientProbe, {
      browser: true,
      cache,
      snapshot: makeSnapshot(),
      key: 'sveltekit:todos',
      box,
    });
    await tick();
    assert.equal(first.text(), 'one|two');

    // The layout's `$: blaze.restore(data.blaze)` on a navigation…
    box.blaze.restore(
      makeSnapshotFromRecords(
        [{ key: 'nav:page', value: [{ id: 9, text: 'page two' }], tags: ['nav'] }],
        { capturedAt: Date.now() },
      ),
    );

    // …and the route component that mounts after it reads through to the staged record.
    const next = mountView(ClientProbe, {
      browser: true,
      cache,
      snapshot: undefined,
      key: 'nav:page',
      box: {},
    });
    await tick();
    assert.equal(next.text(), 'page two', 'the navigation record renders on first read');

    await next.unmount();
    await first.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'teardown leaves no views');
  });

  it('never regresses a local write, and is idempotent', async () => {
    const cache = await makeCache();
    const box = {};
    const mounted = mountView(ClientProbe, {
      browser: true,
      cache,
      snapshot: makeSnapshot(),
      key: 'sveltekit:todos',
      box,
    });
    await tick();

    const local = [{ id: 3, text: 'three' }];
    cache.set('sveltekit:todos', local);
    await tick();
    assert.equal(mounted.text(), 'three', 'the local write wins immediately');

    // The same snapshot comes back on every flush — staging it again changes nothing…
    box.blaze.restore(makeSnapshot());
    await tick();
    assert.equal(mounted.text(), 'three', 'a restore cannot clobber a live write');
    assert.equal(cache.peek('sveltekit:todos'), local, 'and the reference survives');

    // …and restoring the identical snapshot twice is free (no duplicate staging).
    box.blaze.restore(makeSnapshot());
    await tick();
    assert.equal(mounted.text(), 'three');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });
});
