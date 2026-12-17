/**
 * The React binding through the shared conformance suite: ten cases, no skips, and a
 * cache and multiplexer left exactly as the run found them.
 *
 * The adapter is deliberately thin — one provider, one `useBlazeValue` probe, four
 * verbs — because the suite's job is to prove the *binding* is wired to the shared
 * multiplexer correctly, not to re-test React.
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

import { BlazeProvider, useBlazeValue } from '@blaze-cache/react';

import { makeCache, tick } from './support.mjs';

/**
 * Mounts one `<BlazeProvider>` with a single value hook, under its own DOM root.
 *
 * The suite is driven inside one outer `act` (so subscription deliveries are flushed
 * where React expects them), which means a *nested* `act` would only queue its work for
 * that outer scope — too late for the suite's synchronous `read()`. `flushSync` is what
 * makes the render land before `read()` answers, and it reads the cache's snapshot
 * directly, so the value it returns is the cache's current one.
 */
function makeReactAdapter(cache) {
  let renders = 0;
  let sequence = 0;

  const Probe = ({ watch, box }) => {
    renders += 1;
    box.value = useBlazeValue(watch);
    return h('i', null, 'probe');
  };

  const tree = (key, box) => h(BlazeProvider, { cache }, h(Probe, { watch: key, box }));

  return {
    id: 'react',
    cache,
    /** One view per mounted hook — the binding's own subscriptions. */
    listenerCount: () => multiplexerStats(cache).views,
    recomputes: () => renders,
    async mount(initial) {
      sequence += 1;
      const key = `react:mount:${sequence}`;
      const box = { value: undefined };
      if (initial !== undefined) cache.set(key, initial);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      flushSync(() => {
        root.render(tree(key, box));
      });
      await tick(); // let the coalesced delivery land before the suite looks at us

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

describe('conformance (react)', () => {
  it('passes every case with no skips and leaves no residue', async () => {
    const cache = await makeCache();
    let report;
    await act(async () => {
      report = await runConformanceSuite(makeReactAdapter(cache), { throwOnFail: false });
    });

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.id, 'react');
    assert.equal(report.skipped, 0, 'the React adapter must not lean on skips');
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
      reports.push(await runConformanceSuite(makeReactAdapter(cache), { throwOnFail: false }));
      reports.push(await runConformanceSuite(makeReactAdapter(cache), { throwOnFail: false }));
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
