/**
 * The Vue binding through the shared conformance suite: ten cases, no skips, and a
 * cache and multiplexer left exactly as the run found them.
 *
 * The adapter is deliberately thin — one plugin, one `useBlazeValue` probe, four
 * verbs — because the suite's job is to prove the *binding* is wired to the shared
 * multiplexer correctly, not to re-test Vue. `recomputes()` counts reference changes
 * on the probe's `shallowRef` (a sync watcher), which is Vue's counterpart of a render.
 *
 * Import order matters: `./support.mjs` first (it installs the happy-dom window before
 * anything pulls in `vue`).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EMPTY_STATS, makeCache, tick } from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  formatConformanceReport,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';
import { createApp, h, watch } from 'vue';
import { createBlazePlugin, useBlazeValue } from '@blaze-cache/vue';

/**
 * Mounts one plugin with a single value probe under its own DOM root.
 *
 * The seed is written *before* the mount, so the composable's initial read is the
 * suite's reference — no delivery, no timing window. Every subsequent change arrives
 * through the subscription, which is exactly the path the suite is exercising.
 */
function makeVueAdapter(cache) {
  let sequence = 0;
  let recomputes = 0;

  return {
    id: 'vue',
    cache,
    /** One view per mounted probe — the binding's own subscriptions. */
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => recomputes,
    async mount(initial) {
      sequence += 1;
      const key = `vue:mount:${sequence}`;
      if (initial !== undefined) cache.set(key, initial);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const box = { ref: undefined };
      let alive = true;
      const app = createApp({
        setup() {
          const value = useBlazeValue(key);
          watch(
            value,
            () => {
              recomputes += 1;
            },
            { flush: 'sync' },
          );
          box.ref = value;
          return () => h('i', 'probe');
        },
      });
      app.use(createBlazePlugin(cache));
      app.mount(container);
      await tick(); // let any coalesced delivery land before the suite looks at us

      return {
        key,
        read() {
          return box.ref.value;
        },
        mutate(next) {
          cache.set(key, next); // no forced update: the throttling case counts real ones
        },
        unmount() {
          if (!alive) return; // idempotent — the suite tears down defensively
          alive = false;
          app.unmount();
          container.remove();
        },
      };
    },
  };
}

describe('conformance (vue)', () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeVueAdapter(cache), { throwOnFail: false });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'vue');
    assert.equal(report.skipped, 0, 'the Vue adapter must not lean on skips');
    assert.equal(report.total, 10);
    assert.ok(
      report.cases.every((entry) => entry.status === 'pass'),
      formatConformanceReport(report),
    );

    assert.deepEqual(cache.keys(), [], 'the run must leave the cache as it found it');
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'every mount the suite made was torn down',
    );
  });

  it('runs twice on the same cache without carrying anything over', async () => {
    const cache = await makeCache();
    const reports = [
      await runConformanceSuite(makeVueAdapter(cache), { throwOnFail: false }),
      await runConformanceSuite(makeVueAdapter(cache), { throwOnFail: false }),
    ];

    for (const report of reports) {
      assert.equal(report.failed, 0, formatConformanceReport(report));
      assert.equal(report.skipped, 0);
    }
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'the second run inherits a clean multiplexer, not the first run’s residue',
    );
  });
});
