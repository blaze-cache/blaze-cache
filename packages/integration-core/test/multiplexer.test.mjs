/**
 * The shared multiplexer: one wildcard listener per cache, coalesced delivery, stable
 * snapshot identity, error isolation and exact teardown.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  emitCacheEvent,
  instrumentCache,
  multiplexerStats,
  queryFilterKey,
  readQueryState,
  subscribeAsyncValue,
  subscribeQuery,
  subscribeTag,
  subscribeValue,
} from '@blaze-cache/integration-core';

import { makeCache, obj, tick } from './support.mjs';

describe('multiplexerStats', () => {
  it('reports zeros for a cache nobody has subscribed to', async () => {
    const cache = await makeCache();
    assert.deepEqual(multiplexerStats(cache), {
      views: 0,
      asyncKeys: 0,
      watchedTags: 0,
      attached: false,
    });
  });
});

describe('refcounting', () => {
  it('N views share exactly one wildcard listener, removed by the last one', async () => {
    const cache = await makeCache();
    const probe = instrumentCache(cache);
    const key = 'mux:refcount';
    cache.set(key, 1);

    const first = [];
    const second = [];
    const stopFirst = subscribeValue(cache, key, (value) => first.push(value));
    const stopSecond = subscribeValue(cache, key, (value) => second.push(value));

    assert.equal(probe.count(), 1, 'two views must register one listener, not two');
    assert.deepEqual(multiplexerStats(cache), {
      views: 2,
      asyncKeys: 0,
      watchedTags: 0,
      attached: true,
    });

    cache.set(key, 2);
    await tick();
    assert.deepEqual(first, [2], 'a view does not deliver on subscribe — read first, then watch');
    assert.deepEqual(second, [2]);

    stopFirst();
    assert.equal(probe.count(), 1, 'the first stop must leave the listener for the second view');
    cache.set(key, 3);
    await tick();
    assert.deepEqual(first, [2], 'a stopped view must not be notified again');
    assert.deepEqual(second, [2, 3]);

    stopSecond();
    assert.equal(probe.count(), 0, 'the last stop must remove the wildcard listener');
    assert.equal(multiplexerStats(cache).attached, false);
    assert.equal(multiplexerStats(cache).views, 0);

    cache.set(key, 4);
    await tick();
    assert.deepEqual(second, [2, 3], 'nothing runs after teardown');
    probe.restore();
  });

  it('unsubscribe is idempotent', async () => {
    const cache = await makeCache();
    const probe = instrumentCache(cache);
    const stop = subscribeValue(cache, 'mux:idempotent', () => {});
    stop();
    stop();
    stop();
    assert.equal(probe.count(), 0, 'repeat stops must not under-count');
    probe.restore();
  });

  it('tag mirrors are released with their last watcher', async () => {
    const cache = await makeCache();
    const stopFirst = subscribeTag(cache, 'react', () => {});
    const stopSecond = subscribeTag(cache, 'react', () => {});
    assert.equal(multiplexerStats(cache).watchedTags, 1, 'one mirror per tag, not per view');
    assert.equal(multiplexerStats(cache).views, 2);
    stopFirst();
    assert.equal(multiplexerStats(cache).watchedTags, 1);
    stopSecond();
    assert.equal(multiplexerStats(cache).watchedTags, 0);
    assert.equal(multiplexerStats(cache).attached, false);
  });
});

describe('throttling', () => {
  it('coalesces a synchronous burst into one notification', async () => {
    const cache = await makeCache();
    const key = 'mux:burst';
    cache.set(key, 0);
    let calls = 0;
    const stop = subscribeValue(cache, key, () => {
      calls += 1;
    });

    for (let i = 1; i <= 10; i += 1) cache.set(key, i);
    assert.equal(calls, 0, 'delivery must leave the mutation tick');
    await tick();
    assert.equal(calls, 1, '10 rapid mutations must produce exactly one recompute');

    await tick();
    assert.equal(calls, 1, 'a coalesced notification must not replay');
    stop();
  });

  it('batches into one trailing timer when throttleMs is positive', async () => {
    const cache = await makeCache();
    const key = 'mux:window';
    cache.set(key, 0);
    let calls = 0;
    const stop = subscribeValue(
      cache,
      key,
      () => {
        calls += 1;
      },
      { throttleMs: 20 },
    );

    for (let i = 1; i <= 5; i += 1) cache.set(key, i);
    await tick(10);
    assert.equal(calls, 0, 'nothing may fire before the window closes');
    await tick(40);
    assert.equal(calls, 1, 'the window must deliver once, trailing');
    stop();
  });

  it('never wakes a view for a read', async () => {
    const cache = await makeCache();
    const key = 'mux:reads';
    cache.set(key, 1);
    let calls = 0;
    const stop = subscribeValue(cache, key, () => {
      calls += 1;
    });

    cache.get(key); // hit
    cache.get('mux:absent'); // miss
    cache.has(key);
    cache.peek(key);
    await tick();
    assert.equal(calls, 0, 'reads must not re-render anything');
    stop();
  });
});

describe('stable identity', () => {
  it('a value view reports the live reference and only real changes', async () => {
    const cache = await makeCache();
    const key = 'mux:identity';
    const value = obj('a');
    cache.set(key, value);
    const seen = [];
    const stop = subscribeValue(cache, key, (next) => seen.push(next));

    cache.set(key, value); // same reference: nothing observable moved
    await tick();
    assert.equal(seen.length, 0, 'rewriting the same reference must not notify');

    const other = obj('b');
    cache.set(key, other);
    await tick();
    assert.deepEqual(seen, [other]);
    assert.equal(seen[0], other, 'the listener receives the live reference, not a copy');

    cache.delete(key);
    await tick();
    assert.equal(seen.length, 2);
    assert.equal(seen[1], undefined, 'a removed key reports undefined');
    stop();
  });

  it('a tag view delivers a frozen, membership-stable key set', async () => {
    const cache = await makeCache();
    cache.set('t1', 1, { tags: ['react'] });
    cache.set('t2', 2, { tags: ['react'] });
    const sets = [];
    const stop = subscribeTag(cache, 'react', (keys) => sets.push(keys));
    assert.equal(sets.length, 0, 'a view does not deliver on subscribe');

    cache.set('t3', 3, { tags: ['react'] });
    await tick();
    assert.equal(sets.length, 1);
    assert.deepEqual([...sets[0]].sort(), ['t1', 't2', 't3']);
    assert.ok(Object.isFrozen(sets[0]), 'the snapshot must be frozen — consumers may share it');

    cache.set('untagged', 4); // outside the tag: must not wake this view
    await tick();
    assert.equal(sets.length, 1, 'a mutation outside the tag must not notify');

    cache.delete('t3');
    await tick();
    assert.equal(sets.length, 2);
    assert.deepEqual([...sets[1]].sort(), ['t1', 't2']);
    stop();
  });
});

describe('error isolation', () => {
  it('a throwing listener is reported once and its peers still run', async () => {
    const cache = await makeCache();
    const key = 'mux:isolation';
    cache.set(key, 1);

    const reported = [];
    let peerCalls = 0;
    let shouldThrow = true;
    const stopPeer = subscribeValue(cache, key, () => {
      peerCalls += 1;
    });
    const stopFailing = subscribeValue(
      cache,
      key,
      () => {
        if (!shouldThrow) return;
        shouldThrow = false;
        throw new Error('intentional listener failure');
      },
      {
        onError: (error) => reported.push(error),
      },
    );

    assert.doesNotThrow(() => cache.set(key, 2), 'a listener failure must not escape the mutation');
    await tick();
    assert.equal(peerCalls, 1, 'the peer must still be notified');
    assert.equal(reported.length, 1, 'the failure must be reported exactly once');
    assert.match(reported[0].message, /intentional listener failure/);

    // The bus keeps working after the failure, and a listener that stops failing stops
    // being reported — nothing is swallowed on the way in, nothing piles up on the way out.
    cache.set(key, 3);
    await tick();
    assert.equal(peerCalls, 2);
    assert.equal(reported.length, 1, 'a healthy mutation must not re-report the old failure');

    stopFailing();
    stopPeer();
  });

  it('an onError that throws does not take the bus down either', async () => {
    const cache = await makeCache();
    const key = 'mux:hostile-onerror';
    cache.set(key, 1);
    let peerCalls = 0;
    const stopPeer = subscribeValue(cache, key, () => {
      peerCalls += 1;
    });
    const stopFailing = subscribeValue(
      cache,
      key,
      () => {
        throw new Error('listener failure');
      },
      {
        onError: () => {
          throw new Error('onError failure');
        },
      },
    );

    assert.doesNotThrow(() => cache.set(key, 2));
    await tick();
    assert.equal(peerCalls, 1);
    stopFailing();
    stopPeer();
  });

  it('falls back to console.error when no onError is supplied', async (t) => {
    const cache = await makeCache();
    const key = 'mux:console-error';
    cache.set(key, 1);
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args));

    const stop = subscribeValue(cache, key, () => {
      throw new Error('nobody told me what to do');
    });
    cache.set(key, 2);
    await tick();
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /subscriber failed/);
    stop();
  });
});

describe('async holders', () => {
  it('shares one holder and one load per key, released by the last subscriber', async () => {
    const cache = await makeCache();
    const key = 'mux:async-share';
    let loads = 0;
    let release;
    const load = () => {
      loads += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };

    const first = [];
    const second = [];
    const stopFirst = subscribeAsyncValue(cache, key, (state) => first.push(state), { load });
    const stopSecond = subscribeAsyncValue(cache, key, (state) => second.push(state), { load });

    assert.equal(loads, 1, 'two subscribers must share one in-flight load');
    assert.equal(multiplexerStats(cache).asyncKeys, 1);
    assert.equal(first[0].status, 'pending');
    assert.equal(second.length, 1, 'a late subscriber converges immediately');
    assert.equal(second[0].status, 'pending');

    release(42);
    await tick();
    assert.equal(first.at(-1).status, 'ready');
    assert.equal(first.at(-1).value, 42);
    assert.equal(second.at(-1).value, 42, 'both subscribers share the settled state');

    stopFirst();
    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'the holder outlives one subscriber');
    stopSecond();
    assert.equal(multiplexerStats(cache).asyncKeys, 0);
    assert.equal(multiplexerStats(cache).attached, false);
  });

  it('refcounts one listener subscribed twice — each handle stops its own subscription', async () => {
    const cache = await makeCache();
    const key = 'mux:async-dup-listener';
    cache.set(key, 1);

    const seen = [];
    const listener = (state) => seen.push(state);
    const stopFirst = subscribeAsyncValue(cache, key, listener);
    const stopSecond = subscribeAsyncValue(cache, key, listener); // same function identity

    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'both subscriptions share one holder');

    stopFirst();
    assert.equal(
      multiplexerStats(cache).asyncKeys,
      1,
      'one subscription remains — the first stop must not release the holder',
    );
    assert.equal(multiplexerStats(cache).attached, true);

    cache.set(key, 2);
    await tick();
    assert.equal(seen.at(-1).value, 2, 'the surviving subscription must still be notified');

    stopSecond();
    assert.equal(multiplexerStats(cache).asyncKeys, 0, 'the last handle releases the holder');
    assert.equal(multiplexerStats(cache).attached, false);
  });

  it('a stale handle never releases a holder another subscriber now owns', async () => {
    const cache = await makeCache();
    const key = 'mux:async-stale-stop';
    cache.set(key, 1);

    const listener = () => {};
    const stopFirst = subscribeAsyncValue(cache, key, listener);
    const stopSecond = subscribeAsyncValue(cache, key, listener);

    stopFirst();

    // A third-party subscriber arrives while the second handle is still unspent.
    const late = [];
    const stopLate = subscribeAsyncValue(cache, key, (state) => late.push(state));
    assert.equal(multiplexerStats(cache).asyncKeys, 1, 'the late subscriber shares the key');
    assert.equal(multiplexerStats(cache).attached, true);

    stopSecond();
    assert.equal(
      multiplexerStats(cache).asyncKeys,
      1,
      'the stale handle must not delete the holder the late subscriber lives on',
    );
    assert.equal(multiplexerStats(cache).attached, true, 'nor detach the live wildcard listener');

    cache.set(key, 2);
    await tick();
    assert.ok(
      late.some((state) => state.value === 2),
      'the late subscriber must never be orphaned',
    );

    stopLate();
    assert.equal(multiplexerStats(cache).asyncKeys, 0);
    assert.equal(multiplexerStats(cache).attached, false);
  });

  it('discards a load a newer event made obsolete', async () => {
    const cache = await makeCache();
    const key = 'mux:async-supersede';
    const states = [];
    const pending = [];
    let loads = 0;
    const load = () => {
      loads += 1;
      return new Promise((resolve) => pending.push(resolve));
    };

    const stop = subscribeAsyncValue(cache, key, (state) => states.push(state), { load });
    assert.equal(states.at(-1).status, 'pending');
    assert.equal(loads, 1);

    const fresh = obj('fresh');
    cache.set(key, fresh); // supersedes the in-flight load
    assert.equal(states.at(-1).status, 'ready');
    assert.equal(states.at(-1).value, fresh);
    assert.equal(loads, 1, 'a ready, non-stale state must not trigger another load');

    pending[0]('stale'); // the slow load finally lands
    await tick();
    assert.equal(states.at(-1).value, fresh, 'a superseded load must never overwrite fresher data');
    stop();
  });

  it('surfaces a rejected loader as an error state', async () => {
    const cache = await makeCache();
    const key = 'mux:async-error';
    const states = [];
    const stop = subscribeAsyncValue(cache, key, (state) => states.push(state), {
      load: () => Promise.reject(new Error('loader exploded')),
    });

    await tick();
    assert.equal(states.at(-1).status, 'error');
    assert.match(states.at(-1).error.message, /loader exploded/);
    stop();
    assert.equal(multiplexerStats(cache).attached, false);
  });

  it('emitCacheEvent drives the eviction rule without a real write', async () => {
    const cache = await makeCache();
    const key = 'mux:async-evict';
    const value = obj('v');
    cache.set(key, value);

    const states = [];
    const stop = subscribeAsyncValue(cache, key, (state) => states.push(state));
    assert.equal(states.at(-1).status, 'ready');

    emitCacheEvent(cache, { type: 'evict', key, value });
    assert.equal(states.at(-1).status, 'ready', 'eviction keeps the value');
    assert.equal(states.at(-1).value, value);
    assert.equal(states.at(-1).stale, true, 'eviction flags it for a background refresh');

    cache.delete(key); // the data really is gone now
    assert.equal(states.at(-1).status, 'pending', 'a real removal clears the state');
    assert.ok(!('value' in states.at(-1)));
    stop();
  });

  it('is a no-op on a cache nobody watches', () => {
    const cache = { keys: () => [], on: () => () => {} };
    assert.doesNotThrow(() => emitCacheEvent(cache, { type: 'remote-invalidate' }));
  });
});

describe('query views', () => {
  const filter = { tags: { any: ['q'] }, limit: 10 };

  it('re-runs on mutations and hands back a stable page', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('q1', { n: 1 }, { tags: ['q'] });

    const states = [];
    const stop = subscribeQuery(cache, filter, (state) => states.push(state));
    assert.equal(states.length, 0, 'a view does not deliver on subscribe');
    assert.equal(readQueryState(cache, filter).status, 'ready');

    cache.set('q2', { n: 2 }, { tags: ['q'] });
    await tick();
    assert.equal(states.length, 1);
    assert.equal(states[0].status, 'ready');
    assert.equal(states[0].result.items.length, 2);

    cache.set('q3', { n: 3 }, { tags: ['other'] }); // outside the filter
    await tick();
    assert.equal(states.length, 1, 'a mutation that cannot change the page must not notify');
    stop();
  });

  it('surfaces a setup error as an error state, never a silent empty page', async () => {
    const cache = await makeCache(); // no indexes: query() throws by design
    const states = [];
    const stop = subscribeQuery(cache, { limit: 10 }, (state) => states.push(state));

    cache.set('x', 1);
    await tick();
    assert.equal(states.length, 1);
    assert.equal(states[0].status, 'error');
    assert.match(String(states[0].error), /indexes: true/);
    assert.equal(readQueryState(cache, { limit: 10 }).status, 'error');
    stop();
  });

  it('runs through queryAsync in async mode', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('qa1', { n: 1 }, { tags: ['qa'] });
    const states = [];
    const stop = subscribeQuery(
      cache,
      { tags: { any: ['qa'] }, limit: 10 },
      (state) => states.push(state),
      { mode: 'async' },
    );

    cache.set('qa2', { n: 2 }, { tags: ['qa'] });
    await tick(20);
    assert.equal(states.at(-1).status, 'ready');
    assert.equal(states.at(-1).result.items.length, 2);
    stop();
  });
});

describe('queryFilterKey', () => {
  it('is stable for equivalent filters and reference-sensitive for functions', () => {
    const a = { prefix: 'p', limit: 10 };
    const b = { prefix: 'p', limit: 10 };
    assert.equal(queryFilterKey(a), queryFilterKey(b), 'an inline rebuild must not resubscribe');
    assert.notEqual(queryFilterKey(a), queryFilterKey({ prefix: 'p', limit: 11 }));
    assert.notEqual(queryFilterKey(a), queryFilterKey({ prefix: 'q', limit: 10 }));

    const where = () => true;
    assert.equal(queryFilterKey({ ...a, where }), queryFilterKey({ ...a, where }));
    assert.notEqual(
      queryFilterKey({ ...a, where }),
      queryFilterKey({ ...a, where: () => true }),
      'a new function identity is a new filter — memoize it to avoid resubscribing',
    );
  });

  it('distinguishes every option that changes the page', () => {
    const base = { limit: 10 };
    const variants = [
      { prefix: 'a' },
      { tags: { any: ['a'] } },
      { tags: { all: ['a'] } },
      { tags: { none: ['a'] } },
      { ttlRange: { min: 1 } },
      { ttlRange: { max: 1 } },
      { keys: ['a'] },
      { cursor: 'a' },
      { includeValues: true },
      { withTotal: true },
      { fullScan: true },
    ];
    const keys = new Set([queryFilterKey(base)]);
    for (const variant of variants) {
      const key = queryFilterKey({ ...base, ...variant });
      assert.ok(!keys.has(key), `${JSON.stringify(variant)} collided with another filter`);
      keys.add(key);
    }
  });
});
