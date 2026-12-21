/**
 * The Pinia binding through the shared conformance suite: ten cases, no skips, and a
 * cache and multiplexer left exactly as the run found them.
 *
 * The adapter is deliberately thin — one fresh Pinia per mount under a unique store id,
 * the seed written *before* the store exists so the plugin's restore is the mount's
 * first read (no delivery, no timing window), and four verbs — because the suite's job
 * is to prove the *binding* is wired to the shared multiplexer correctly, not to
 * re-test Pinia. `recomputes()` counts the plugin's own grouped `$patch` deliveries
 * through a sync `$subscribe`, which adds no view of its own to the multiplexer.
 *
 * Import order matters: `./support.mjs` first (it installs the happy-dom window before
 * anything pulls in `vue`/`pinia`).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EMPTY_STATS, installBlaze, keyFor, makeCache, tagsFor, tick } from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  formatConformanceReport,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';
import { defineStore } from 'pinia';
import { shallowRef } from 'vue';

/**
 * Mounts one plugin-bound store under its own key.
 *
 * The seed is written first, so the composable's initial read is the suite's reference —
 * the restore supplies it synchronously, and every subsequent change arrives through
 * the subscription, which is exactly the path the suite is exercising.
 */
function makePiniaAdapter(cache) {
  let sequence = 0;
  let recomputes = 0;

  return {
    id: 'pinia',
    cache,
    /** One view per mounted store — the binding's own subscriptions. */
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => recomputes,
    async mount(initial) {
      sequence += 1;
      const storeId = `mount${sequence}`;
      const key = keyFor(storeId);
      // The record carries the store's *state shape* — the plugin restores fields, so the
      // seed lands as `{ value }` and the restore hands `initial` back by reference.
      if (initial !== undefined) cache.set(key, { value: initial }, { tags: tagsFor(storeId) });

      const { pinia } = installBlaze(cache);
      const useStore = defineStore(
        storeId,
        () => {
          const value = shallowRef();
          return { value };
        },
        { blaze: {} },
      );
      const store = useStore(pinia);

      // The binding's cache→store deliveries are the plugin's grouped `$patch` calls;
      // counting them counts recomputes without adding a view of its own.
      const stopCounting = store.$subscribe(
        (mutation) => {
          if (mutation.type === 'patch function') recomputes += 1;
        },
        { detached: true, flush: 'sync' },
      );
      await tick(); // let any coalesced delivery land before the suite looks at us

      return {
        key,
        read() {
          return store.value;
        },
        mutate(next) {
          store.value = next; // store-driven: exercises the writer, like a real action would
        },
        unmount() {
          stopCounting();
          store.$dispose();
        },
      };
    },
  };
}

describe('conformance (pinia)', () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makePiniaAdapter(cache), { throwOnFail: false });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'pinia');
    assert.equal(report.skipped, 0, 'the Pinia adapter must not lean on skips');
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
      await runConformanceSuite(makePiniaAdapter(cache), { throwOnFail: false }),
      await runConformanceSuite(makePiniaAdapter(cache), { throwOnFail: false }),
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
