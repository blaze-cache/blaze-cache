/**
 * The Solid binding's own behaviour on top of the shared conformance floor: signal
 * identity, the query's cursor discipline, the async machine's converge-on-subscribe,
 * the context's failure modes — and the client-only guard, which needs a child process,
 * because this suite itself runs under `--conditions=browser` by design.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSignal } from 'solid-js';

import { emitCacheEvent, multiplexerStats } from '@blaze-cache/integration-core';
import {
  createBlazeAsyncValue,
  createBlazeQuery,
  createBlazeValue,
  useBlaze,
} from '@blaze-cache/solid';

import { EMPTY_STATS, makeCache, mount, obj, tick } from './support.mjs';

describe('createBlazeValue', () => {
  it('hands back the cache’s live reference and follows it', async () => {
    const cache = await makeCache();
    const value = obj({ n: 1 });
    cache.set('value:key', value);

    const m = mount(cache, () => createBlazeValue('value:key'));
    assert.equal(m.ctx(), value, 'by identity — no clone, no proxy');

    const next = obj({ n: 2 });
    cache.set('value:key', next);
    await tick();
    assert.equal(m.ctx(), next, 'follows the reference change');

    cache.set('value:unrelated', obj({ n: 3 }));
    await tick();
    assert.equal(m.ctx(), next, 'an unrelated write changes nothing');

    cache.delete('value:key');
    await tick();
    assert.equal(m.ctx(), undefined, 'gone means gone');

    m.unmount();
    m.unmount(); // idempotent, like a defensive double unmount
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'the last unmount removes the view');
  });

  it('refcounts views: N accessors, and the last unmount releases them', async () => {
    const cache = await makeCache();
    const a = mount(cache, () => createBlazeValue('shared:key'));
    const b = mount(cache, () => createBlazeValue('shared:key'));

    assert.equal(multiplexerStats(cache).views, 2, 'one view per accessor');

    a.unmount();
    assert.equal(multiplexerStats(cache).views, 1, 'one owner left, one view left');

    b.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });
});

describe('createBlazeQuery', () => {
  const PAGE = {
    prefix: 'todos:',
    limit: 5,
    includeValues: true,
    maxEntries: 100,
    maxValueBytes: 65536,
  };

  const seedTodos = async (cache) => {
    for (let i = 0; i < 12; i += 1) cache.set(`todos:${i}`, { id: i, done: i % 2 === 0 });
  };

  it('shows a live page and pages forward with loadMore(), back with refresh()', async () => {
    const cache = await makeCache({ indexes: true });
    await seedTodos(cache);

    const m = mount(cache, () => createBlazeQuery(PAGE));
    const first = m.ctx();
    assert.equal(first.status, 'ready');
    assert.equal(first.items.length, 5);
    // Lexicographic key order: 0, 1, 10, 11, 2 | 3, 4, 5, 6, 7 | 8, 9
    assert.equal(first.items[0].key, 'todos:0');
    assert.equal(first.items[0].value.id, 0, 'includeValues rides along with the row');
    assert.notEqual(first.nextCursor, null);

    first.loadMore();
    const second = m.ctx();
    assert.equal(second.items.length, 5, 'cursors page — they do not accumulate');
    assert.equal(second.items[0].key, 'todos:3', 'the next page starts after the cursor');

    second.refresh();
    assert.equal(m.ctx().items[0].key, 'todos:0', 'refresh restarts at page one');

    m.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('follows a filter accessor when its dependency changes', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('t:a:1', { n: 1 });
    cache.set('t:b:1', { n: 2 });

    const m = mount(cache, () => {
      const [q, setQ] = createSignal('a');
      const page = createBlazeQuery(() => ({ prefix: `t:${q()}:`, limit: 10 }));
      return { page, setQ };
    });

    assert.equal(m.ctx.page().items[0].key, 't:a:1');
    m.ctx.setQ('b'); // no tick: the computed re-runs synchronously
    assert.equal(m.ctx.page().items[0].key, 't:b:1', 'a content change re-subscribes');

    m.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('throws core’s setup error when indexes are off, and subscribes nothing', async () => {
    const cache = await makeCache(); // indexes off

    assert.throws(
      () => mount(cache, () => createBlazeQuery({ prefix: 'x:', limit: 5 })),
      /query\(\) requires createCache\(\{ indexes: true \}\)/,
      'a misconfigured cache must fail loudly, not render "no results"',
    );
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'a rejected setup must not leave a listener behind',
    );
  });
});

describe('createBlazeAsyncValue', () => {
  it('walks pending → ready → pending on the live reference', async () => {
    const cache = await makeCache();
    const m = mount(cache, () => createBlazeAsyncValue('async:key'));
    assert.equal(m.ctx().status, 'pending');

    const value = obj({ id: 1 });
    cache.set('async:key', value);
    await tick();
    const ready = m.ctx();
    assert.equal(ready.status, 'ready');
    assert.equal(ready.value, cache.peek('async:key'), 'the cache’s own reference, by identity');

    cache.delete('async:key');
    await tick();
    assert.equal(m.ctx().status, 'pending', 'the data is gone — nothing to keep stale');

    m.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('converges a late subscriber immediately with the holder’s state', async () => {
    const cache = await makeCache();
    const value = obj({ id: 7 });
    cache.set('async:converge', value);

    const first = mount(cache, () => createBlazeAsyncValue('async:converge'));
    assert.equal(first.ctx().status, 'ready');

    // Synthetic eviction: the entry stays resident, but the holder keeps the value and
    // flags it stale — a state a fresh `readAsyncState` cannot produce here, which is
    // exactly what makes the immediate converge observable.
    //
    // Asserted synchronously on purpose: the default loader starts a refresh the moment
    // the state turns `stale`, and because this eviction is synthetic the entry is still
    // resident — so the refresh settles one microtask later and clears the flag again.
    emitCacheEvent(cache, { type: 'evict', key: 'async:converge', value });
    assert.equal(first.ctx().stale, true, 'evict keeps the value and flags it stale');

    const late = mount(cache, () => createBlazeAsyncValue('async:converge'));
    // Still no tick: the holder converges the new subscriber during subscribe itself.
    // The seed read could only ever say "ready, not stale" — only the converge
    // delivers the flag.
    assert.equal(late.ctx().status, 'ready');
    assert.equal(late.ctx().stale, true, 'the holder’s state arrives, not the seed’s');
    assert.equal(late.ctx().value, value);

    await tick(); // let the loaders’ in-flight reads settle before teardown
    first.unmount();
    late.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('stays pending for a missing key instead of spinning the default loader', async () => {
    const cache = await makeCache(); // non-tiered: getAsync degrades to the sync get()
    const m = mount(cache, () => createBlazeAsyncValue('async:absent'));

    await tick();
    await tick();
    assert.equal(m.ctx().status, 'pending', 'a miss settles back to pending, exactly once');

    m.unmount();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });
});

describe('context', () => {
  it('useBlaze outside a provider fails with the actionable error', () => {
    assert.throws(() => useBlaze(), /no Blaze context found/);
  });

  it('resolves the exact cache the provider was given', async () => {
    const cache = await makeCache();
    const m = mount(cache, () => useBlaze().cache);
    assert.equal(m.ctx, cache, 'the hand-off is the instance, not a wrapper');
    m.unmount();
  });
});

describe('client-only guard', () => {
  it('throws on the first call during a server render', () => {
    // The one condition this suite cannot create from inside itself: run a child
    // WITHOUT `--conditions=browser`, so `solid-js/web` resolves the Node (server)
    // build, `isServer` is true, and the guard must fire before anything else.
    const fixture = fileURLToPath(new URL('./fixtures/server-entry.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [fixture], { encoding: 'utf8' });

    assert.notEqual(result.status, 0, `the server render should have failed:\n${result.stdout}`);
    assert.match(result.stderr, /useBlaze\(\) is client-only/);
    assert.match(result.stderr, /refuses to run during a server render/);
  });
});
