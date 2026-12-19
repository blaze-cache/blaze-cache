/**
 * The snapshot window: the cache-shaped facade a server render and the first client pass
 * drive before the real wasm cache exists.
 *
 * These are unit tests of the facade itself — reads through the staged overlay, queued
 * writes, ordered replay with its gap-fills, the flush promise, and the query page the
 * window runs without indexes. The provider's swap and parity live in
 * `provider.test.mjs`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SNAPSHOT_VERSION,
  makeSnapshotFromRecords,
  readRestored,
  restoreSnapshot,
} from '@blaze-cache/integration-core/snapshot';

import { SnapshotWindow } from '../dist/window.js';

import { makeCache, tick } from './support.mjs';

const build = (records, overrides = {}) =>
  makeSnapshotFromRecords(records, { capturedAt: 5, ...overrides });

describe('reads', () => {
  it('serves the snapshot through every read surface, with has() pinned to false', () => {
    const win = new SnapshotWindow(
      build([
        { key: 'a', value: { from: 'snapshot' }, tags: ['t'], storedAt: 10 },
        { key: 'b', value: 'plain' },
      ]),
    );

    assert.equal(
      win.has('a'),
      false,
      'reads must fall through to the overlay, never short-circuit',
    );
    assert.deepEqual(win.peek('a'), { from: 'snapshot' });
    assert.deepEqual(win.keys(), ['a', 'b'], 'sorted, and both readable');
    assert.deepEqual(win.keysWithTag('t'), ['a']);
    assert.deepEqual(win.tagsOf('a'), ['t']);
    assert.deepEqual(win.tagsOf('b'), []);
    // The restored-only reader React's getServerSnapshot uses agrees with the through-read.
    assert.deepEqual(readRestored(win, 'a'), { from: 'snapshot' });
    assert.equal(win.has('missing'), false);
    assert.equal(win.peek('missing'), undefined);
    assert.deepEqual(win.keys(), ['a', 'b'], 'a miss must not disturb the key list');
  });

  it('starts empty without a snapshot and degrades to empty for one it cannot read', () => {
    assert.deepEqual(new SnapshotWindow().keys(), []);
    assert.deepEqual(new SnapshotWindow(null).keys(), []);
    assert.deepEqual(new SnapshotWindow({ version: 999, records: [] }).keys(), []);
    assert.deepEqual(new SnapshotWindow('not a snapshot').keys(), []);
  });

  it('hides expired records from every reader at once', async () => {
    const win = new SnapshotWindow();
    win.set('live', 1);
    win.set('dead', 2, { ttlMs: 1 });
    await tick(5);

    assert.equal(win.peek('dead'), undefined, 'stagedRecord is the single read gate');
    assert.deepEqual(win.keys(), ['live']);
    assert.equal(win.tagsOf('dead').length, 0, 'even the tag mirror sees nothing');
    assert.equal(readRestored(win, 'dead'), undefined);
    assert.deepEqual(
      win.toSnapshot().records.map((record) => record.key),
      ['live'],
    );
  });

  it('keeps two windows apart — no shared records between instances', () => {
    const first = new SnapshotWindow(build([{ key: 'shared', value: 'first' }]));
    const second = new SnapshotWindow(build([{ key: 'shared', value: 'second' }]));

    assert.equal(first.peek('shared'), 'first');
    assert.equal(second.peek('shared'), 'second');
    first.clear();
    assert.equal(first.peek('shared'), undefined);
    assert.equal(second.peek('shared'), 'second', 'clearing one window must not reach the other');
  });
});

describe('writes', () => {
  it('stages a set so reads see it immediately and emits set', () => {
    const win = new SnapshotWindow();
    const events = [];
    const off = win.on((event) => events.push(event));

    win.set('k', { n: 1 }, { tags: ['t'], ttlMs: 0 }); // 0 means "never", like core
    off();

    assert.deepEqual(win.peek('k'), { n: 1 });
    assert.deepEqual(win.keys(), ['k']);
    assert.deepEqual(win.tagsOf('k'), ['t']);
    assert.deepEqual(events, [{ type: 'set', key: 'k' }]);
  });

  it('delete answers for the overlay, evicts, and emits only when something was there', () => {
    const win = new SnapshotWindow(build([{ key: 'k', value: 1 }]));
    const events = [];
    const off = win.on((event) => events.push(event));

    assert.equal(win.delete('k'), true);
    assert.equal(win.peek('k'), undefined);
    assert.equal(win.delete('k'), false, 'a second delete has nothing staged');
    assert.equal(win.delete('never-staged'), false);
    off();

    assert.deepEqual(events, [{ type: 'delete', key: 'k' }], 'a no-op delete must not wake hooks');
  });

  it('invalidateTags evicts by tag, returns the keys it dropped, and always queues', () => {
    const win = new SnapshotWindow(
      build([
        { key: 'tagged', value: 1, tags: ['t'] },
        { key: 'other', value: 2, tags: ['u'] },
      ]),
    );
    const events = [];
    const off = win.on((event) => events.push(event));

    assert.deepEqual(win.invalidateTags('t'), ['tagged']);
    assert.equal(win.peek('tagged'), undefined);
    assert.equal(win.peek('other'), 2);

    assert.deepEqual(win.invalidateTags('nothing-matches'), [], 'still queues — core always does');
    off();

    assert.deepEqual(events, [{ type: 'invalidate', keys: ['tagged'], tags: ['t'] }]);
  });

  it('clear empties the window and emits only when it held something', () => {
    const win = new SnapshotWindow(build([{ key: 'a', value: 1 }]));
    const events = [];
    const off = win.on((event) => events.push(event));

    win.clear();
    assert.deepEqual(win.keys(), []);
    win.clear(); // second time: nothing to announce
    off();

    assert.deepEqual(events, [{ type: 'clear' }]);
  });

  it('isolates a throwing listener from its peers', () => {
    const win = new SnapshotWindow();
    const seen = [];
    win.on(() => {
      throw new Error('bad subscriber');
    });
    win.on((event) => seen.push(event.type));

    const original = console.error;
    console.error = () => {};
    try {
      win.set('k', 1);
    } finally {
      console.error = original;
    }
    assert.deepEqual(seen, ['set'], 'the healthy listener still ran');
  });
});

describe('replay', () => {
  it('applies queued writes to the real cache in call order, after the restore', async () => {
    const win = new SnapshotWindow(
      build([
        { key: 'a', value: 'snapshot' },
        { key: 'b', value: 'snapshot' },
      ]),
    );
    win.set('c', 'first write');
    win.delete('a');
    win.set('c', 'second write'); // the later set wins — order is the contract

    const cache = await makeCache();
    restoreSnapshot(cache, win.toSnapshot()); // the provider's order: restore, then replay
    win.replay(cache);

    assert.equal(cache.get('c'), 'second write', 'a write made pre-swap beats the snapshot');
    assert.equal(cache.has('a'), false, 'a queued delete must not be undone by the restore');
    assert.equal(readRestored(cache, 'b'), 'snapshot', 'untouched records survive as staged reads');
    assert.equal(cache.keys().length, 1, 'only the set is live — the snapshot is not a write');
    await win.flush(); // settles only after the replay
  });

  it('gap-fills a removal against a record the cache already carried staged', async () => {
    const win = new SnapshotWindow(build([{ key: 'k', value: 'snapshot' }]));
    win.delete('k'); // queued: the window had it

    const cache = await makeCache();
    // The cache prop may already carry staged records (a previous provider, a test) —
    // the restore stages this one too, and the queued delete must still outrank it.
    restoreSnapshot(cache, build([{ key: 'k', value: 'snapshot' }]));
    win.replay(cache);

    assert.equal(readRestored(cache, 'k'), undefined, 'the gap-fill evicts what delete cannot see');
    assert.equal(cache.has('k'), false);
  });

  it('gap-fills tag invalidation and clear the same way', async () => {
    const win = new SnapshotWindow();
    win.invalidateTags('t');
    win.clear();

    const cache = await makeCache();
    restoreSnapshot(
      cache,
      build([
        { key: 'staged-t', value: 1, tags: ['t'] },
        { key: 'staged-u', value: 2, tags: ['u'] },
      ]),
    );
    win.replay(cache);

    assert.equal(readRestored(cache, 'staged-t'), undefined, 'the tag purge reached the overlay');
    assert.deepEqual(
      readRestored(cache, 'staged-u'),
      undefined,
      '…and the queued clear took everything with it',
    );
  });

  it('replays exactly once', async () => {
    const win = new SnapshotWindow();
    win.set('k', 'v');

    const first = await makeCache();
    const second = await makeCache();
    win.replay(first);
    win.replay(second); // a second call is a no-op, not a second application

    assert.equal(first.get('k'), 'v');
    assert.equal(second.has('k'), false);
    await win.flush();
  });

  it('keeps the flush promise pending until a replay settles it', async () => {
    const win = new SnapshotWindow();
    win.set('k', 1);

    let settled = false;
    void win.flush().then(() => {
      settled = true;
    });
    await tick();
    assert.equal(settled, false, 'writes have not reached any cache yet');

    win.replay(await makeCache());
    await win.flush();
    assert.equal(settled, true);
  });

  it('rejects the flush promise when creation failed, exactly once', async () => {
    const win = new SnapshotWindow();
    win.settle(new Error('creation failed'));

    await assert.rejects(win.flush(), /creation failed/);
    win.settle(); // idempotent: the first settlement wins, the rejection stands
    await assert.rejects(win.flush(), /creation failed/);
  });
});

describe('toSnapshot', () => {
  it('carries the readable records with their tags and TTLs, skipping what is dead', async () => {
    const win = new SnapshotWindow();
    win.set('live', { n: 1 }, { tags: ['t'], ttlMs: 60_000 });
    win.set('dead', { n: 2 }, { ttlMs: 1 });
    await tick(5);

    const snapshot = win.toSnapshot();
    assert.equal(snapshot.version, SNAPSHOT_VERSION);
    assert.deepEqual(
      snapshot.records.map((record) => record.key),
      ['live'],
      'an expired record must not become readable on the other side of the swap',
    );
    const [record] = snapshot.records;
    assert.deepEqual(record.value, { n: 1 });
    assert.deepEqual(record.tags, ['t']);
    assert.ok(record.ttlMs > 0 && record.ttlMs <= 60_000);

    // Round-trip: what the provider stages into the real cache reads back the same way.
    const cache = await makeCache();
    restoreSnapshot(cache, snapshot);
    assert.deepEqual(readRestored(cache, 'live'), { n: 1 });
    assert.equal(readRestored(cache, 'dead'), undefined);
  });
});

describe('query', () => {
  const seeded = async () => {
    const win = new SnapshotWindow();
    win.set('a:1', { n: 1 }, { tags: ['t1'] });
    win.set('a:2', { n: 2 }, { tags: ['t1', 't2'], ttlMs: 60_000 });
    win.set('b:1', { n: 3 }, { tags: ['t2'], ttlMs: 5_000 });
    win.set('a:3', { n: 4 }, { ttlMs: 1 }); // expires immediately
    await tick(5);
    return win;
  };
  const keysOf = (page) => page.items.map((item) => item.key);

  it('scans sorted keys with prefix, tag and TTL filters — no indexes needed', async () => {
    const win = await seeded();

    // The one deliberate divergence from core: the window never throws the
    // `indexes: true` setup error, because it always scans. (A misconfigured app hears
    // about it after the swap, from core, which is when it matters.)
    assert.deepEqual(keysOf(win.query({ prefix: 'a:', limit: 10 })), ['a:1', 'a:2']);
    assert.deepEqual(keysOf(win.query({ tags: { any: ['t2'] }, limit: 10 })), ['a:2', 'b:1']);
    assert.deepEqual(keysOf(win.query({ tags: { all: ['t1', 't2'] }, limit: 10 })), ['a:2']);
    assert.deepEqual(keysOf(win.query({ tags: { none: ['t1'] }, limit: 10 })), ['b:1']);
    assert.deepEqual(keysOf(win.query({ ttlRange: { min: 30_000 }, limit: 10 })), ['a:1', 'a:2']);
    assert.deepEqual(keysOf(win.query({ ttlRange: { max: 10_000 }, limit: 10 })), ['b:1']);
    assert.deepEqual(keysOf(win.query({ keys: ['b:1', 'a:1'], limit: 10 })), ['a:1', 'b:1']);
    assert.deepEqual(keysOf(win.query({ prefix: 'nothing:', limit: 10 })), []);
  });

  it('pages with limit and cursor, and reports a total when asked', async () => {
    const win = await seeded();

    const first = win.query({ prefix: 'a:', limit: 1 });
    assert.deepEqual(keysOf(first), ['a:1']);
    assert.equal(first.nextCursor, 'a:1');
    assert.equal(first.total, undefined);

    const second = win.query({ prefix: 'a:', limit: 1, cursor: first.nextCursor });
    assert.deepEqual(keysOf(second), ['a:2']);
    assert.equal(second.nextCursor, null, 'the page ends where the matches do');

    const counted = win.query({ prefix: 'a:', limit: 1, withTotal: true });
    assert.equal(counted.total, 2, 'withTotal counts beyond the page');
    assert.deepEqual(keysOf(counted), ['a:1']);
  });

  it('applies where under fullScan and includeValues under both caps', async () => {
    const win = await seeded();

    const filtered = win.query({
      where: (summary) => summary.tags.includes('t2'),
      fullScan: true,
      limit: 10,
    });
    assert.deepEqual(keysOf(filtered), ['a:2', 'b:1']);

    const values = win.query({
      prefix: 'a:',
      limit: 10,
      includeValues: true,
      maxEntries: 10,
      maxValueBytes: 1_000,
    });
    assert.deepEqual(
      values.items.map((item) => item.value),
      [{ n: 1 }, { n: 2 }],
      'values come back by reference, exactly like get()',
    );

    const capped = win.query({
      prefix: 'a:',
      limit: 10,
      includeValues: true,
      maxEntries: 10,
      maxValueBytes: 15, // one { n: 1 } row is ~10 bytes; the second does not fit
    });
    assert.equal(capped.items.length, 1);
    assert.equal(capped.truncated, true);
    assert.equal(capped.nextCursor, 'a:1', 'the cut row stays reachable for loadMore');
  });

  it("mirrors core's validation messages", async () => {
    const win = await seeded();

    assert.throws(
      () => win.query({ limit: 0 }),
      new RangeError('[blaze-cache] query() requires a positive integer `limit`.'),
    );
    assert.throws(
      () => win.query({ limit: 10, includeValues: true }),
      new TypeError(
        '[blaze-cache] includeValues: true requires finite `maxEntries` and `maxValueBytes` caps.',
      ),
    );
    assert.throws(
      () => win.query({ limit: 10, where: () => true }),
      new TypeError('[blaze-cache] `where` requires `fullScan: true` with no indexed constraint.'),
    );
    assert.throws(
      () => win.query({ limit: 10, fullScan: true, prefix: 'a:' }),
      new TypeError(
        '[blaze-cache] `fullScan: true` cannot be combined with prefix/tags/ttlRange/keys.',
      ),
    );
  });

  it('exposes the same page through queryAsync, as a rejection for a bad filter', async () => {
    const win = await seeded();
    assert.deepEqual(keysOf(await win.queryAsync({ prefix: 'b:', limit: 10 })), ['b:1']);
    await assert.rejects(win.queryAsync({ limit: 0 }), RangeError);
  });
});

describe('async reads', () => {
  it('getAsync resolves the staged value, or undefined', async () => {
    const win = new SnapshotWindow(build([{ key: 'k', value: { n: 1 } }]));
    assert.deepEqual(await win.getAsync('k'), { n: 1 });
    assert.equal(await win.getAsync('missing'), undefined);
  });
});

describe('the overlay listener on the window', () => {
  it('attaches one removal listener per window and lets go on clear', () => {
    const active = new Set();
    const original = SnapshotWindow.prototype.on;
    SnapshotWindow.prototype.on = function (listener) {
      const stop = original.call(this, listener);
      active.add(listener);
      return () => {
        active.delete(listener);
        stop();
      };
    };

    try {
      const snapshot = build([{ key: 'a', value: 1 }]);
      const first = new SnapshotWindow(snapshot);
      const second = new SnapshotWindow(snapshot);

      assert.equal(active.size, 2, 'each window carries exactly its own listener');
      first.clear();
      assert.equal(active.size, 1, 'clearing one window detaches only its listener');
      second.clear();
      assert.equal(active.size, 0, 'the last window empty releases the last listener');
    } finally {
      SnapshotWindow.prototype.on = original;
    }
  });
});
