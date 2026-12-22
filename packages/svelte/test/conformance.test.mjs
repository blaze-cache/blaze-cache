/**
 * The Svelte binding through the shared conformance suite: ten cases, no skips, and a
 * cache and multiplexer left exactly as the run found them — the **classic store path**
 * (`blazeStore` over `readable`), which is the surface Svelte 4 and 5 share.
 *
 * The adapter is deliberately thin — one probe component, four verbs — because the
 * suite's job is to prove the *binding* is wired to the shared multiplexer correctly,
 * not to re-test Svelte. `recomputes()` counts the probe's `$:` re-runs (its
 * counterpart of a render), and `read()` goes through `get(store)` for a synchronous
 * read of the store's current value.
 *
 * Import order matters: `./support.mjs` first (it installs the happy-dom window before
 * anything pulls in `svelte`).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { get } from 'svelte/store';

import { EMPTY_STATS, compileView, makeCache, mountView, tick } from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  formatConformanceReport,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';

const Probe = await compileView(
  'conformance-classic',
  `<script>
  import { setBlazeContext, blazeStore } from '@blaze-cache/svelte';

  export let cache;
  export let key;
  export let box;
  export let bump;

  setBlazeContext(cache);
  const store = blazeStore(key);
  box.store = store;

  $: {
    box.value = $store;
    bump?.();
  }
</script>
<i>probe</i>`,
);

/**
 * Mounts one probe under its own DOM root.
 *
 * The seed is written *before* the mount, so the store's initial read is the suite's
 * reference — no delivery, no timing window. Every subsequent change arrives through
 * the subscription, which is exactly the path the suite is exercising.
 */
function makeSvelteAdapter(cache) {
  let sequence = 0;
  let recomputes = 0;

  return {
    id: 'svelte',
    cache,
    /** One view per mounted probe — the binding's own subscriptions. */
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => recomputes,
    async mount(initial) {
      sequence += 1;
      const key = `svelte:mount:${sequence}`;
      if (initial !== undefined) cache.set(key, initial);

      const box = {};
      const mounted = mountView(Probe, {
        cache,
        key,
        box,
        bump: () => {
          recomputes += 1;
        },
      });
      await tick(); // let any coalesced delivery land before the suite looks at us

      return {
        key,
        read() {
          return get(box.store);
        },
        mutate(next) {
          cache.set(key, next); // no forced update: the throttling case counts real ones
        },
        unmount: () => mounted.unmount(),
      };
    },
  };
}

describe('conformance (svelte)', () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeSvelteAdapter(cache), { throwOnFail: false });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'svelte');
    assert.equal(report.skipped, 0, 'the Svelte adapter must not lean on skips');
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
      await runConformanceSuite(makeSvelteAdapter(cache), { throwOnFail: false }),
      await runConformanceSuite(makeSvelteAdapter(cache), { throwOnFail: false }),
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
