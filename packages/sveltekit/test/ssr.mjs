/**
 * The server half of the suite — and why this file is not named `*.test.mjs`: it must
 * run **without** `--conditions=browser`. Svelte's root export ships two builds (the
 * package's `browser` condition selects the client one), and `render()` needs the server
 * build's `setContext` — production SvelteKit keeps the two apart the same way, as a
 * separate server bundle from the client bundle. The package's `test` script runs this
 * file first, plain, then every `*.test.mjs` under the browser condition.
 *
 * What it proves: the per-request facade the root layout installs during SSR paints the
 * `load` snapshot, keeps two concurrent requests apart (no module singleton — the
 * cross-request leakage risk), and leaves no subscriber behind when the render ends.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { render } from 'svelte/server';

import { multiplexerStats } from '@blaze-cache/integration-core';
import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';
import { BlazeKitServerCache, setBlazeKitContext } from '@blaze-cache/sveltekit';

import { EMPTY_STATS, LAYOUT_PROBE, compileView, makeSnapshot, todos } from './support.mjs';

/** The same probe source the client half mounts — compiled for the server target. */
const ServerProbe = await compileView('probe-server', LAYOUT_PROBE, { generate: 'server' });

/** The rendered text of an SSR body: drop Svelte's anchors and every tag. */
const bodyText = (html) => html.replace(/<!--[^]*?-->/g, '').replace(/<[^>]*>/g, '');

describe('setBlazeKitContext during SSR', () => {
  it('paints the load snapshot through a per-request facade', () => {
    const snapshot = makeSnapshot();
    const box = {};
    const { body } = render(ServerProbe, {
      props: { browser: false, snapshot, key: 'sveltekit:todos', box },
    });

    assert.equal(bodyText(body), 'one|two');
    assert.ok(
      box.blaze.cache instanceof BlazeKitServerCache,
      'the server context serves the facade, never a shared cache',
    );
    assert.deepEqual(box.blaze.cache.peek('sveltekit:todos'), todos());
    assert.ok(box.blaze.restore instanceof Function, 'the handle exposes the navigation hook');

    // The render is over: nothing stays subscribed to this request's facade.
    assert.deepEqual(
      multiplexerStats(box.blaze.cache),
      EMPTY_STATS,
      'an SSR render leaves no listeners behind',
    );
  });

  it('shares nothing between two concurrent renders', () => {
    const snapshot = makeSnapshot();
    const first = {};
    const second = {};
    // `render()` is lazy — reading `body` is what runs the component, so each render is
    // forced here before the isolation assertions look at what it installed.
    const firstOut = render(ServerProbe, {
      props: { browser: false, snapshot, key: 'sveltekit:todos', box: first },
    });
    const secondOut = render(ServerProbe, {
      props: { browser: false, snapshot, key: 'sveltekit:todos', box: second },
    });
    assert.equal(bodyText(firstOut.body), 'one|two');
    assert.equal(bodyText(secondOut.body), 'one|two');

    assert.notEqual(first.blaze.cache, second.blaze.cache, 'one facade per request');
    first.blaze.cache.set('only:first', [{ id: 9, text: 'leak' }]);
    assert.equal(second.blaze.cache.has('only:first'), false, "request B never sees A's write");

    // …and each render's `restore()` (the navigation path) stays on its own instance.
    first.blaze.restore(
      makeSnapshotFromRecords([{ key: 'nav:first', value: [{ id: 1, text: 'x' }] }], {
        capturedAt: Date.now(),
      }),
    );
    assert.equal(first.blaze.cache.has('nav:first'), true);
    assert.equal(second.blaze.cache.has('nav:first'), false);
  });
});
