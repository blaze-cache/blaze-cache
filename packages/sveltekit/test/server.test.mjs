/**
 * The per-request server cache: reads, core-matching query semantics, local writes that
 * broadcast only inside this instance, the insert-if-absent restore contract, and the
 * isolation promise (two concurrent renders share nothing).
 *
 * Pure Node on purpose — the facade is the *server* half, and it must be fully testable
 * without a DOM, a window or wasm: that is what it exists for.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SNAPSHOT_VERSION, makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';

import { BlazeKitServerCache } from '@blaze-cache/sveltekit';
import { makeSnapshot, tick, todos } from './support.mjs';

describe('BlazeKitServerCache reads', () => {
  it('serves the snapshot records by reference', () => {
    const snapshot = makeSnapshot();
    const cache = new BlazeKitServerCache(snapshot);

    assert.equal(cache.has('sveltekit:todos'), true);
    assert.equal(cache.has('sveltekit:nope'), false);
    assert.equal(cache.peek('sveltekit:nope'), undefined);
    assert.deepEqual([...cache.keys()].sort(), ['sveltekit:notice', 'sveltekit:todos']);
    assert.deepEqual(cache.tagsOf('sveltekit:todos'), ['framework', 'sveltekit']);
    assert.deepEqual(cache.keysWithTag('sveltekit'), ['sveltekit:todos']);
    assert.deepEqual(cache.keysWithTag('missing'), []);

    // Identity, not equality: the exact object the snapshot carried, never a clone.
    assert.equal(
      cache.peek('sveltekit:todos'),
      snapshot.records.find((record) => record.key === 'sveltekit:todos').value,
    );
    assert.deepEqual(cache.peek('sveltekit:todos'), todos());
  });

  it('degrades to empty on a malformed or version-unsupported snapshot', () => {
    for (const bad of [undefined, null, 42, 'snapshot', {}, { version: 999, records: [] }]) {
      const cache = new BlazeKitServerCache(bad);
      assert.deepEqual([...cache.keys()], [], `snapshot ${JSON.stringify(bad)} must yield empty`);
    }
    // …and a future version is refused outright, not half-read.
    const future = makeSnapshotFromRecords([{ key: 'k', value: 1 }], {
      version: SNAPSHOT_VERSION + 1,
    });
    assert.deepEqual([...new BlazeKitServerCache(future).keys()], []);
  });
});

describe('BlazeKitServerCache query', () => {
  const cache = new BlazeKitServerCache(
    makeSnapshotFromRecords(
      [
        { key: 'q:a', value: 1, tags: ['t', 'x'] },
        { key: 'q:b', value: 2, tags: ['t'] },
        { key: 'q:c', value: 3, tags: ['t', 'x'] },
        { key: 'q:d', value: 4, tags: ['x'] },
        { key: 'other:z', value: 5, tags: ['t'] },
      ],
      { capturedAt: 1000 },
    ),
  );

  it('filters by prefix in ascending key order with a last-key cursor', () => {
    const page1 = cache.query({ prefix: 'q:', limit: 2 });
    assert.deepEqual(
      page1.items.map((item) => item.key),
      ['q:a', 'q:b'],
    );
    assert.equal(page1.nextCursor, 'q:b', 'nextCursor is the last key of the page');

    const page2 = cache.query({ prefix: 'q:', limit: 2, cursor: page1.nextCursor });
    assert.deepEqual(
      page2.items.map((item) => item.key),
      ['q:c', 'q:d'],
    );
    assert.equal(page2.nextCursor, null, 'the last page offers no cursor');
  });

  it('honours the tag filter with core’s exact-membership semantics', () => {
    const any = cache.query({ limit: 10, tags: { any: ['x'] } });
    assert.deepEqual(
      any.items.map((item) => item.key),
      ['q:a', 'q:c', 'q:d'],
    );

    const all = cache.query({ limit: 10, tags: { all: ['t', 'x'] } });
    assert.deepEqual(
      all.items.map((item) => item.key),
      ['q:a', 'q:c'],
    );

    const none = cache.query({ limit: 10, tags: { none: ['x'] } });
    assert.deepEqual(
      none.items.map((item) => item.key),
      ['other:z', 'q:b'],
    );
  });

  it('applies keys, ttlRange and withTotal like core', () => {
    const allow = cache.query({ limit: 10, keys: ['q:d', 'other:z', 'absent'] });
    assert.deepEqual(
      allow.items.map((item) => item.key),
      ['other:z', 'q:d'],
    );

    const withTotal = cache.query({ prefix: 'q:', limit: 2, withTotal: true });
    assert.equal(withTotal.total, 4, 'total counts every match, not the page');
    assert.equal('total' in cache.query({ prefix: 'q:', limit: 2 }), false, 'absent unless asked');

    // A permanent entry (ttlMs: null) matches only a range without `max` — core's rule.
    const permanent = new BlazeKitServerCache(
      makeSnapshotFromRecords([{ key: 'p:1', value: 1 }], { capturedAt: 1 }),
    );
    assert.equal(permanent.query({ limit: 5, ttlRange: { max: 100 } }).items.length, 0);
    assert.equal(permanent.query({ limit: 5, ttlRange: { min: 1 } }).items.length, 1);
  });

  it('returns values only under includeValues with its caps required', () => {
    const summary = cache.query({ prefix: 'q:', limit: 1 });
    assert.equal('value' in summary.items[0], false, 'summaries are metadata-only by default');

    const withValues = cache.query({
      prefix: 'q:',
      limit: 1,
      includeValues: true,
      maxEntries: 10,
      maxValueBytes: 1024,
    });
    assert.equal(withValues.items[0].value, 1);

    assert.throws(
      () => cache.query({ limit: 1, includeValues: true }),
      { name: 'TypeError', message: /includeValues: true requires finite/ },
      'the same setup error core raises',
    );
  });

  it('mirrors core’s limit and where guards', () => {
    assert.throws(() => cache.query({ limit: 0 }), {
      name: 'RangeError',
      message: '[blaze-cache] query() requires a positive integer `limit`.',
    });
    assert.throws(() => cache.query({ limit: 5, where: (row) => row.key === 'q:a' }), {
      name: 'TypeError',
      message: /`where` requires `fullScan: true`/,
    });
    const scan = cache.query({ limit: 5, fullScan: true, where: (row) => row.key === 'q:a' });
    assert.deepEqual(
      scan.items.map((item) => item.key),
      ['q:a'],
    );
  });

  it('queryAsync answers the same page, and rejects a bad filter like query throws', async () => {
    const page = await cache.queryAsync({ prefix: 'q:', limit: 2 });
    assert.deepEqual(
      page.items.map((item) => item.key),
      ['q:a', 'q:b'],
    );
    await assert.rejects(() => cache.queryAsync({ limit: -1 }), { name: 'RangeError' });
  });
});

describe('BlazeKitServerCache writes stay local and broadcast inside the instance', () => {
  it('set/delete/invalidateTags update rows and notify only this instance’s listeners', async () => {
    const cache = new BlazeKitServerCache(makeSnapshot());
    const events = [];
    const detach = cache.on((event) => events.push(event));

    cache.set('local:one', { n: 1 }, { tags: ['local'] });
    assert.equal(cache.peek('local:one').n, 1);
    assert.deepEqual(cache.tagsOf('local:one'), ['local']);

    // No ttlMs (or a non-positive one) means "never expires", exactly like core.
    cache.set('local:ttl', 1, { ttlMs: 0 });
    assert.equal(cache.query({ limit: 1, ttlRange: { max: 10 } }).items.length, 0);

    cache.delete('local:one');
    assert.equal(cache.has('local:one'), false);

    cache.set('local:keep', 2, { tags: ['bulk'] });
    cache.invalidateTags(['bulk']);
    assert.equal(cache.has('local:keep'), false);

    assert.deepEqual(
      events.map((event) => event.type),
      ['set', 'set', 'delete', 'set', 'invalidate'],
      'the wildcard listener sees every local change, in order',
    );

    // Another instance hears none of it — the isolation guarantee, observed.
    const other = new BlazeKitServerCache(makeSnapshot());
    const heard = [];
    other.on((event) => heard.push(event));
    cache.set('local:three', 3);
    assert.deepEqual(heard, []);
    assert.equal(other.has('local:three'), false);

    const beforeDetach = events.length;
    detach();
    cache.set('local:four', 4);
    assert.equal(events.length, beforeDetach, 'detaching stops the delivery');
  });

  it('adopt is insert-if-absent: a local write beats a snapshot, a newer snapshot beats an older one', () => {
    const cache = new BlazeKitServerCache(makeSnapshot([{ key: 'x:1', value: 'old' }]));

    // A live write is never clobbered by a later restore of the same key.
    cache.set('sveltekit:notice', 'written locally');
    cache.adopt(makeSnapshot());
    assert.equal(cache.peek('sveltekit:notice'), 'written locally');

    // Of two snapshots, the newer staged record wins; the older one is refused.
    const older = makeSnapshotFromRecords([{ key: 'x:2', value: 'v1' }], { capturedAt: 100 });
    const newer = makeSnapshotFromRecords([{ key: 'x:2', value: 'v2' }], { capturedAt: 200 });
    const staged = new BlazeKitServerCache(older);
    staged.adopt(newer);
    assert.equal(staged.peek('x:2'), 'v2');
    staged.adopt(older);
    assert.equal(staged.peek('x:2'), 'v2', 'the older snapshot cannot regress a staged row');

    // Re-staging the same snapshot is a no-op, so a reactive restore can fire every flush.
    const before = staged.peek('x:2');
    staged.adopt(newer);
    assert.equal(staged.peek('x:2'), before);
  });

  it('two instances over the same snapshot share nothing', async () => {
    const snapshot = makeSnapshot();
    const a = new BlazeKitServerCache(snapshot);
    const b = new BlazeKitServerCache(snapshot);
    a.set('only:a', 1);
    await tick();
    assert.equal(b.has('only:a'), false, 'request B never sees request A’s write');
    assert.notEqual(a, b);
  });
});
