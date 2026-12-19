/**
 * The Next binding through the shared conformance suite: ten cases, no skips, and a
 * cache and multiplexer left exactly as the run found them.
 *
 * The adapter mounts the **real** `<BlazeCacheProvider>` (with a ready-made cache, so the
 * suite drives the same instance the hooks end up on) around one value probe. That makes
 * the suite exercise this package's own wiring — the window→cache swap included — rather
 * than re-testing React's provider.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { act, createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  formatConformanceReport,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';

import { BlazeCacheProvider, useBlazeValue } from '@blaze-cache/next';

import { makeCache, tick } from './support.mjs';

/**
 * Mounts one `<BlazeCacheProvider>` with a single value probe, under its own DOM root.
 *
 * `flushSync` is what makes each render land before the suite's synchronous `read()`, and
 * `tick` is what lets the provider's swap (an effect, a microtask later) complete before
 * the suite looks at subscriptions or values.
 */
function makeNextAdapter(cache) {
  let renders = 0;
  let sequence = 0;

  const Probe = ({ watch, box }) => {
    renders += 1;
    box.value = useBlazeValue(watch);
    return h('i', null, 'probe');
  };

  const tree = (key, box) => h(BlazeCacheProvider, { cache }, h(Probe, { watch: key, box }));

  return {
    id: 'next',
    cache,
    /** One view per mounted hook — the binding's own subscriptions. */
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => renders,
    async mount(initial) {
      sequence += 1;
      const key = `next:mount:${sequence}`;
      const box = { value: undefined };
      if (initial !== undefined) cache.set(key, initial);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      flushSync(() => {
        root.render(tree(key, box));
      });
      // The provider builds the cache in an effect and swaps window→cache in a microtask;
      // inside the suite's outer `act`, React *holds* that update until something forces a
      // flush. Without the second `flushSync` the probe is still subscribed to the window
      // when the suite inspects listeners — exactly the "not wired to the cache" failure.
      await tick();
      flushSync(() => {
        root.render(tree(key, box));
      });

      let live = root;
      return {
        key,
        read() {
          // Fresh elements every call, so React actually re-renders the probe instead of
          // bailing out on identical props — and the snapshot it reads is current.
          flushSync(() => {
            live.render(tree(key, box));
          });
          return box.value;
        },
        mutate(next) {
          cache.set(key, next); // no forced render: the throttling case counts real ones
        },
        unmount() {
          if (live === null) return; // idempotent — StrictMode unmounts twice
          flushSync(() => {
            live.unmount();
          });
          container.remove();
          live = null;
        },
      };
    },
  };
}

describe('conformance (next)', () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    let report;
    await act(async () => {
      report = await runConformanceSuite(makeNextAdapter(cache), { throwOnFail: false });
    });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'next');
    assert.equal(report.skipped, 0, 'the Next adapter must not lean on skips');
    assert.equal(report.total, 10);
    assert.ok(
      report.cases.every((entry) => entry.status === 'pass'),
      formatConformanceReport(report),
    );

    assert.deepEqual(cache.keys(), [], 'the run must leave the cache as it found it');
    assert.deepEqual(
      multiplexerStats(cache),
      { views: 0, asyncKeys: 0, watchedTags: 0, attached: false },
      'every mount the suite made was torn down',
    );
  });

  it('runs twice on the same cache without carrying anything over', async () => {
    const cache = await makeCache();
    const reports = [];
    await act(async () => {
      reports.push(await runConformanceSuite(makeNextAdapter(cache), { throwOnFail: false }));
      reports.push(await runConformanceSuite(makeNextAdapter(cache), { throwOnFail: false }));
    });

    for (const report of reports) {
      assert.equal(report.failed, 0, formatConformanceReport(report));
      assert.equal(report.skipped, 0);
    }
    assert.deepEqual(
      multiplexerStats(cache),
      { views: 0, asyncKeys: 0, watchedTags: 0, attached: false },
      'the second run inherits a clean multiplexer, not the first run’s residue',
    );
  });
});
