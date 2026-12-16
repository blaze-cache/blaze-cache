/**
 * The conformance harness itself: a well-behaved adapter clears all ten cases, a
 * misbehaving one fails the case that names its sin, and a run leaves no residue.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { multiplexerStats, subscribeValue } from '@blaze-cache/integration-core';
import {
  CONFORMANCE_CASE_NAMES,
  ConformanceError,
  formatConformanceReport,
  instrumentCache,
  runConformanceSuite,
} from '@blaze-cache/integration-core/testing';

import { makeCache } from './support.mjs';

/**
 * The smallest possible binding: one key, one subscription, four verbs. It is what a
 * framework adapter collapses to once rendering is stripped away, which is exactly what
 * makes it useful as the reference implementation.
 */
function makeAdapter({ cache, id = 'test-adapter', async = false } = {}) {
  let live = 0;
  let sequence = 0;
  return {
    id,
    cache,
    listenerCount: () => live,
    mount(initial) {
      sequence += 1;
      const key = `${id}:mount:${sequence}`;
      if (initial !== undefined) cache.set(key, initial);
      let stop = subscribeValue(cache, key, () => {});
      live += 1;
      const mount = {
        key,
        read: () => cache.peek(key),
        mutate: (next) => cache.set(key, next),
        unmount() {
          if (stop === undefined) return; // idempotent: StrictMode unmounts twice
          stop();
          stop = undefined;
          live -= 1;
        },
      };
      return async ? Promise.resolve(mount) : mount;
    },
  };
}

/** An adapter that violates the by-reference contract by handing back a copy every time. */
function makeCloningAdapter(cache) {
  const base = makeAdapter({ cache, id: 'cloner' });
  return {
    ...base,
    mount(initial) {
      const mount = base.mount(initial);
      return {
        ...mount,
        read() {
          const value = mount.read();
          return value === undefined ? undefined : { ...value };
        },
      };
    },
  };
}

async function captureFailure(run) {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('runConformanceSuite', () => {
  it('passes every case for a well-behaved adapter', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeAdapter({ cache }));

    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.ok, true);
    assert.equal(report.skipped, 0, 'a complete adapter should not skip anything');
    assert.equal(report.total, CONFORMANCE_CASE_NAMES.length);
    assert.deepEqual(
      report.cases.map((entry) => entry.name),
      [...CONFORMANCE_CASE_NAMES],
      'the report must cover the documented cases in order',
    );
    assert.ok(
      report.cases.every((entry) => entry.status === 'pass'),
      formatConformanceReport(report),
    );
    assert.equal(report.id, 'test-adapter');
    assert.ok(report.durationMs >= 0);

    assert.deepEqual(cache.keys(), [], 'a run must leave the cache as it found it');
    assert.deepEqual(
      multiplexerStats(cache),
      { views: 0, asyncKeys: 0, watchedTags: 0, attached: false },
      'a run must leave no listener behind',
    );
  });

  it('accepts an adapter whose mount is asynchronous', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeAdapter({ cache, async: true }), {
      throwOnFail: false,
    });
    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.equal(report.skipped, 0);
  });

  it('reports progress through onCase and formats a readable report', async () => {
    const cache = await makeCache();
    const seen = [];
    const report = await runConformanceSuite(makeAdapter({ cache, id: 'react' }), {
      onCase: (result) => seen.push(result.name),
    });

    assert.deepEqual(seen, [...CONFORMANCE_CASE_NAMES]);
    const text = formatConformanceReport(report);
    assert.match(text, /conformance: react — 10 passed, 0 failed, 0 skipped/);
    assert.match(text, /\[ok\]/);
    assert.ok(!text.includes('[FAIL]'));
    for (const name of CONFORMANCE_CASE_NAMES) assert.ok(text.includes(name), name);
    for (const entry of report.cases)
      assert.ok(entry.detail, `${entry.name} should explain itself`);
  });

  it('prefers the adapter\u2019s own emit path when it has one', async () => {
    const cache = await makeCache();
    const base = makeAdapter({ cache, id: 'emitter' });
    const delivered = [];
    const adapter = {
      ...base,
      mount(initial) {
        const mount = base.mount(initial);
        return { ...mount, emit: (event) => delivered.push(event.type) };
      },
    };

    const report = await runConformanceSuite(adapter, { throwOnFail: false });
    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.deepEqual(
      delivered,
      ['evict', 'invalidate'],
      'the binding must receive the events itself when it declares a delivery path',
    );
  });

  it('runs against a caller-supplied key prefix without leaving anything behind', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeAdapter({ cache }), {
      keyPrefix: 'conformance:fixed',
      throwOnFail: false,
    });
    assert.equal(report.failed, 0, formatConformanceReport(report));
    assert.deepEqual(cache.keys(), []);
  });
});

describe('runConformanceSuite failure modes', () => {
  it('names the contract an adapter broke and keeps running the rest', async () => {
    const cache = await makeCache();
    const error = await captureFailure(() => runConformanceSuite(makeCloningAdapter(cache)));

    assert.ok(error instanceof ConformanceError, `expected a ConformanceError, got ${error}`);
    assert.equal(
      error.report.total,
      CONFORMANCE_CASE_NAMES.length,
      'one failure must not abort the run',
    );
    assert.equal(error.report.ok, false);
    assert.ok(error.report.failed >= 1);

    const identity = error.report.cases.find((entry) => entry.name === 'identity');
    assert.equal(identity.status, 'fail');
    assert.match(String(identity.error.message), /by-reference/);
    assert.match(error.message, /conformance suite failed for "cloner"/);
    assert.match(error.message, /✗ identity/);
    assert.match(formatConformanceReport(error.report), /\[FAIL\] identity/);

    const teardown = error.report.cases.find((entry) => entry.name === 'zero-listeners');
    assert.equal(teardown.status, 'pass', 'an unrelated case must still be judged on its merits');
    assert.deepEqual(cache.keys(), [], 'a failed run must still clean up after itself');
  });

  it('returns the report instead of throwing when throwOnFail is false', async () => {
    const cache = await makeCache();
    const report = await runConformanceSuite(makeCloningAdapter(cache), { throwOnFail: false });
    assert.equal(report.ok, false);
    assert.ok(report.failed >= 1);
    assert.ok(report.cases.some((entry) => entry.status === 'pass'));
  });

  it('fails setup — rather than skipping nine cases — when there is no cache', async () => {
    const cacheless = {
      id: 'cacheless',
      mount: () => ({ read: () => undefined, mutate() {}, unmount() {} }),
    };

    const error = await captureFailure(() => runConformanceSuite(cacheless));
    assert.ok(error instanceof ConformanceError);
    assert.equal(error.report.total, 1);
    assert.equal(error.report.cases[0].name, 'setup');
    assert.equal(error.report.cases[0].status, 'fail');
    assert.match(error.message, /no cache/);

    const report = await runConformanceSuite(cacheless, { throwOnFail: false });
    assert.equal(report.ok, false);
    assert.equal(report.cases[0].name, 'setup');
  });
});

describe('instrumentCache', () => {
  it('counts live registrations and restores the cache untouched', async () => {
    const cache = await makeCache();
    const probe = instrumentCache(cache);
    assert.equal(probe.count(), 0);

    const offFirst = cache.on(() => {});
    const offSecond = cache.on(() => {});
    assert.equal(probe.count(), 2);
    assert.equal(probe.registrations(), 2, 'registrations are cumulative, live or not');

    offFirst();
    assert.equal(probe.count(), 1, 'an unsubscribe must decrement exactly once');
    offFirst(); // core's unsubscribe is idempotent; so is ours
    assert.equal(probe.count(), 1, 'a repeated unsubscribe must not under-count');
    offSecond();
    assert.equal(probe.count(), 0);

    probe.restore();
    const offAfter = cache.on(() => {});
    offAfter();
    assert.equal(probe.count(), 0, 'a restored probe stops observing');
    assert.equal(multiplexerStats(cache).attached, false);
  });

  it('is what the refcount case measures deltas against', async () => {
    const cache = await makeCache();
    const probe = instrumentCache(cache);
    const before = probe.count();

    const stopFirst = subscribeValue(cache, 'probe:a', () => {});
    const stopSecond = subscribeValue(cache, 'probe:b', () => {});
    assert.equal(probe.count() - before, 1, 'two views, one registration');

    stopFirst();
    assert.equal(probe.count() - before, 1, 'the shared listener outlives one view');
    stopSecond();
    assert.equal(probe.count() - before, 0, 'the last view removes it');
    probe.restore();
  });
});
