/**
 * The same ten conformance cases driven through the **runes path** — `blazeValue` as a
 * `$state.raw` cell over `createSubscriber`. This is the roadmap's "conformance suite
 * runs in runes mode specifically with an identity assertion": the suite's `identity`
 * case demands `Object.is(read(), seed)`, and a rune state that regressed from
 * `$state.raw` to plain `$state` would hand back a proxy and fail it. This file is the
 * CI guard that makes such a refactor red.
 *
 * Self-skips below Svelte 5.7 (no `createSubscriber`, no `svelte/reactivity`) — the
 * `svelte-4` CI leg runs it and reports skipped, not failed.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  EMPTY_STATS,
  compileView,
  makeCache,
  mountView,
  runesAvailable,
  tick,
} from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';
import {
  formatConformanceReport,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';

const Probe = runesAvailable
  ? await compileView(
      'conformance-runes',
      `<script>
  import { setBlazeContext } from '@blaze-cache/svelte';
  import { blazeValue } from '@blaze-cache/svelte/runes';

  let { cache, key, box, seed, bump } = $props();

  setBlazeContext(cache);
  const handle = blazeValue(key);

  $effect(() => {
    box.value = handle.current;
    bump?.();
  });
</script>
<i>probe</i>`,
    )
  : null;

/**
 * The runes twin of the classic adapter: same four verbs, but `read()` goes through the
 * handle the *effect* keeps current (the subscription only exists while an effect reads
 * `handle.current`, and the adapter awaits a tick after every mount — so by the time the
 * suite reads, the effect has attached the view).
 */
function makeRunesAdapter(cache) {
  let sequence = 0;
  let recomputes = 0;

  return {
    id: 'svelte-runes',
    cache,
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => recomputes,
    async mount(initial) {
      sequence += 1;
      const key = `svelte-runes:mount:${sequence}`;
      if (initial !== undefined) cache.set(key, initial);

      const box = {};
      const mounted = mountView(Probe, {
        cache,
        key,
        box,
        seed: initial ?? null,
        bump: () => {
          recomputes += 1;
        },
      });
      await tick();

      return {
        key,
        read() {
          return box.value;
        },
        mutate(next) {
          cache.set(key, next);
        },
        unmount: () => mounted.unmount(),
      };
    },
  };
}

describe('conformance (svelte runes)', { skip: !runesAvailable && 'needs Svelte >= 5.7' }, () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeRunesAdapter(cache), { throwOnFail: false });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'svelte-runes');
    assert.equal(report.skipped, 0, 'the runes adapter must not lean on skips');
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
      await runConformanceSuite(makeRunesAdapter(cache), { throwOnFail: false }),
      await runConformanceSuite(makeRunesAdapter(cache), { throwOnFail: false }),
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
