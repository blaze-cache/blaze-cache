/**
 * The Solid binding through the shared conformance suite: ten cases, no skips, and a
 * cache and multiplexer left exactly as the run found them.
 *
 * The adapter is deliberately thin — one provider, one `createBlazeValue` probe, four
 * verbs — because the suite's job is to prove the *binding* is wired to the shared
 * multiplexer correctly, not to re-test Solid. `recomputes()` counts runs of a
 * `createComputed` that reads the accessor, which is Solid's counterpart of a render;
 * the throttling case then asserts a burst of mutations coalesces into at most one.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createComputed, createComponent, createRoot } from 'solid-js';

import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  formatConformanceReport,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';
import { BlazeProvider, createBlazeValue } from '@blaze-cache/solid';

import { EMPTY_STATS, makeCache, tick } from './support.mjs';

/**
 * Mounts one `<BlazeProvider>` with a single value probe under its own `createRoot`.
 *
 * The seed is written *before* the mount, so the accessor's initial read is the suite's
 * reference — no delivery, no timing window. Every later change arrives through the
 * subscription, which is the path the suite exercises; `read()` answers straight from
 * the signal, and every freshness assertion in the suite is tick-guarded.
 */
function makeSolidAdapter(cache) {
  let sequence = 0;
  let recomputes = 0;

  return {
    id: 'solid',
    cache,
    /** One view per mounted probe — the binding's own subscriptions. */
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => recomputes,
    async mount(initial) {
      sequence += 1;
      const key = `solid:mount:${sequence}`;
      if (initial !== undefined) cache.set(key, initial);

      let accessor;
      let alive = true;
      const dispose = createRoot((d) => {
        createComponent(BlazeProvider, {
          cache,
          get children() {
            return createComponent(() => {
              accessor = createBlazeValue(key);
              // Solid's counterpart of a render: one run per delivered reference change.
              createComputed(() => {
                accessor();
                recomputes += 1;
              });
              return null;
            }, {});
          },
        });
        return d;
      });
      await tick(); // let any coalesced delivery land before the suite looks at us

      return {
        key,
        read: () => accessor(),
        mutate: (next) => cache.set(key, next), // no forced update: the throttling case counts real ones
        unmount() {
          if (!alive) return; // idempotent — the suite tears down defensively
          alive = false;
          dispose();
        },
      };
    },
  };
}

describe('conformance (solid)', () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeSolidAdapter(cache), { throwOnFail: false });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'solid');
    assert.equal(report.skipped, 0, 'the Solid adapter must not lean on skips');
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
      await runConformanceSuite(makeSolidAdapter(cache), { throwOnFail: false }),
      await runConformanceSuite(makeSolidAdapter(cache), { throwOnFail: false }),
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
