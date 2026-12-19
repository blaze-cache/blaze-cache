/**
 * The snapshot bridge: safe serialization, deny-by-default redaction, version skew, and a
 * restore that is emphatically *not* a write.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_SNAPSHOT_LIMIT,
  SNAPSHOT_VERSION,
  clearRestored,
  embedSnapshot,
  evictRestored,
  evictRestoredByTags,
  makeSnapshot,
  makeSnapshotFromRecords,
  parseSnapshot,
  readRestored,
  readThrough,
  restoredKeys,
  restoredRecords,
  restoreSnapshot,
  stringifySnapshot,
} from '@blaze-cache/integration-core/snapshot';
import { readAsyncState } from '@blaze-cache/integration-core';

import { makeCache, tick } from './support.mjs';

describe('safe serialization', () => {
  const NASTY = '</script><!--x\u2028y\u2029z';

  it('escapes everything that could break out of an inline payload', () => {
    const snapshot = makeSnapshotFromRecords([{ key: 'k', value: NASTY }], { capturedAt: 1 });
    const json = stringifySnapshot(snapshot);

    assert.ok(!json.includes('</'), 'a closing tag sequence must be escaped');
    assert.ok(!json.includes('<!--'), 'a comment opener must be escaped');
    assert.ok(!json.includes('\u2028'), 'U+2028 must be escaped');
    assert.ok(!json.includes('\u2029'), 'U+2029 must be escaped');
    assert.ok(!json.includes('<'), 'no raw angle bracket should survive');

    const parsed = parseSnapshot(json);
    assert.equal(parsed.records[0].value, NASTY, 'every escape must read back unchanged');
  });

  it('embeds as inert application/json with exactly one closing tag', () => {
    const snapshot = makeSnapshotFromRecords([{ key: 'k', value: NASTY }], { capturedAt: 1 });
    const html = embedSnapshot(snapshot);

    assert.ok(html.startsWith('<script type="application/json" id="blaze-cache-snapshot">'));
    assert.ok(html.endsWith('</script>'));
    assert.equal(
      html.indexOf('</script>'),
      html.length - '</script>'.length,
      'only the tag we opened',
    );
    assert.equal(embedSnapshot(snapshot, { id: 'payload' }).includes('id="payload"'), true);
  });

  it('rejects an id that could escape its attribute', () => {
    const snapshot = makeSnapshotFromRecords([{ key: 'k', value: 1 }], { capturedAt: 1 });
    assert.throws(() => embedSnapshot(snapshot, { id: 'a"b' }), TypeError);
    assert.throws(() => embedSnapshot(snapshot, { id: 'a<b' }), TypeError);
    assert.throws(() => embedSnapshot(snapshot, { id: '' }), TypeError);
    assert.throws(() => embedSnapshot(snapshot, { id: 'a&b' }), TypeError);
  });

  it('parses only a well-formed payload of its own version', () => {
    const snapshot = makeSnapshotFromRecords([{ key: 'k', value: 1 }], { capturedAt: 1 });
    assert.ok(parseSnapshot(stringifySnapshot(snapshot)));
    assert.equal(parseSnapshot('not json'), null);
    assert.equal(parseSnapshot(''), null);
    assert.equal(parseSnapshot(null), null);
    assert.equal(parseSnapshot('[]'), null);
    assert.equal(parseSnapshot('{"version":"1","records":[]}'), null, 'version must be a number');
    assert.equal(parseSnapshot('{"version":1}'), null, 'records must be an array');
    assert.equal(
      parseSnapshot(JSON.stringify({ version: SNAPSHOT_VERSION + 1, capturedAt: 1, records: [] })),
      null,
      'an unknown version degrades to no snapshot',
    );
  });
});

describe('redaction', () => {
  const RECORDS = [
    { key: 'api:token:abc', value: 'secret' },
    { key: 'session:cookie:xyz', value: 'secret' },
    { key: 'react:user:1', value: 'public' },
  ];

  it('drops sensitive keys by default', () => {
    const snapshot = makeSnapshotFromRecords(RECORDS, { capturedAt: 1 });
    assert.deepEqual(
      snapshot.records.map((record) => record.key),
      ['react:user:1'],
      'a redacted record must not even leave its key behind',
    );
  });

  it('can mask instead of drop, and a masked record is never restored', async () => {
    const snapshot = makeSnapshotFromRecords(RECORDS, { capturedAt: 1, redaction: 'mask' });
    assert.equal(snapshot.records.length, 3, 'mask keeps the row so the gap is visible');
    const masked = snapshot.records.find((record) => record.key === 'api:token:abc');
    assert.equal(masked.value, null);
    assert.equal(masked.redacted, true);

    const cache = await makeCache();
    const result = restoreSnapshot(cache, snapshot);
    assert.equal(result.restored, 1, 'only the non-sensitive record may be staged');
    assert.equal(result.skipped, 2, 'both masked records must be refused');
    assert.equal(readRestored(cache, 'api:token:abc'), undefined);
    assert.equal(readRestored(cache, 'session:cookie:xyz'), undefined);
    assert.equal(readRestored(cache, 'react:user:1'), 'public');
    clearRestored(cache);
  });

  it('lets an explicit allow-list override a deny', () => {
    const allowed = makeSnapshotFromRecords(RECORDS, {
      capturedAt: 1,
      allow: ['api:token:abc'],
    });
    assert.deepEqual(
      allowed.records.map((record) => record.key).sort(),
      ['api:token:abc', 'react:user:1'],
      'allow is the only override, and it is per-key',
    );

    const everything = makeSnapshotFromRecords(RECORDS, { capturedAt: 1, allow: [/./] });
    assert.equal(everything.records.length, 3, 'a catch-all allow-list turns redaction off');
  });

  it('applies extra deny patterns on top of the shared ones', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const records = [{ key: 'custom:private', value: 1 }];
    assert.equal(
      makeSnapshotFromRecords(records, { deny: [/private/], capturedAt: 1 }).records.length,
      0,
    );
    assert.equal(
      makeSnapshotFromRecords(records, { deny: [/private/], allow: [/private/], capturedAt: 1 })
        .records.length,
      1,
      'a deny added by the caller is still overridable by allow',
    );
    warn.mock.restore();
  });

  it('redacts on client-side capture too', async () => {
    const cache = await makeCache();
    cache.set('api:token:leaked', 'secret');
    cache.set('plain', 'public');
    const snapshot = makeSnapshot(cache, { capturedAt: 1 });
    assert.deepEqual(
      snapshot.records.map((record) => record.key),
      ['plain'],
      'a live capture must apply the same policy as a server capture',
    );
  });
});

describe('makeSnapshotFromRecords', () => {
  it('normalizes records and skips malformed ones with a warning', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const snapshot = makeSnapshotFromRecords(
      [
        { key: 'ok', value: 1, tags: ['t'], ttlMs: 500, storedAt: 7 },
        { key: '', value: 1 }, // empty key
        { key: 'bad-tags', value: 1, tags: 'not-an-array' },
        { key: 'bad-ttl', value: 1, ttlMs: 'soon' },
        { key: 'no-value-field' }, // value is legitimately undefined
        null,
      ],
      { capturedAt: 99 },
    );

    assert.deepEqual(
      snapshot.records.map((record) => record.key),
      ['ok', 'no-value-field'],
    );
    assert.equal(snapshot.records[0].ttlMs, 500);
    assert.equal(snapshot.records[0].storedAt, 7);
    assert.deepEqual(snapshot.records[0].tags, ['t']);
    assert.equal(
      snapshot.records[1].storedAt,
      99,
      'records without storedAt fall back to capturedAt',
    );
    assert.equal(warn.mock.callCount(), 1, 'losing records is loud, redaction is silent');
    assert.match(warn.mock.calls[0].arguments[0], /malformed/);
  });

  it('caps the record count and says so', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const records = Array.from({ length: 10 }, (_, index) => ({ key: `k${index}`, value: index }));
    const snapshot = makeSnapshotFromRecords(records, { limit: 4, capturedAt: 1 });
    assert.equal(snapshot.records.length, 4);
    assert.equal(DEFAULT_SNAPSHOT_LIMIT, 1000);
    assert.match(warn.mock.calls[0].arguments[0], /limit of 4/);
    warn.mock.restore();
  });

  it('writes an unknown version verbatim so a reader can refuse it', () => {
    const snapshot = makeSnapshotFromRecords([], { version: 42, capturedAt: 1 });
    assert.equal(snapshot.version, 42);
    assert.equal(parseSnapshot(JSON.stringify(snapshot)), null);
  });

  it('rejects a non-array input', () => {
    assert.throws(() => makeSnapshotFromRecords('nope'), TypeError);
    assert.throws(() => makeSnapshotFromRecords(null), TypeError);
  });
});

describe('makeSnapshot', () => {
  it('captures a live cache with values, tags and TTLs', async () => {
    const cache = await makeCache({ indexes: true });
    cache.set('s1', { n: 1 }, { tags: ['snap'], ttlMs: 60_000 });
    cache.set('s2', { n: 2 }, { tags: ['snap'] });

    const snapshot = makeSnapshot(cache, { capturedAt: 1 });
    assert.equal(snapshot.version, SNAPSHOT_VERSION);
    assert.equal(snapshot.capturedAt, 1);
    assert.deepEqual(snapshot.records.map((record) => record.key).sort(), ['s1', 's2']);
    const first = snapshot.records.find((record) => record.key === 's1');
    assert.deepEqual(first.tags, ['snap']);
    assert.ok(
      first.ttlMs > 55_000 && first.ttlMs <= 60_000,
      `expected the TTL left on write, got ${first.ttlMs}`,
    );
    assert.deepEqual(first.value, { n: 1 }, 'values are captured whole, never summarized');
  });

  it('honours an allow-list on a cache without indexes', async () => {
    const cache = await makeCache(); // no indexes: query({ keys }) throws, so the bounded read runs
    cache.set('f1', { n: 1 });
    cache.set('f2', { n: 2 });

    const snapshot = makeSnapshot(cache, { keys: ['f1', 'f2'], capturedAt: 1 });
    assert.deepEqual(snapshot.records.map((record) => record.key).sort(), ['f1', 'f2']);
    assert.deepEqual(
      makeSnapshot(cache, { keys: ['f1'], capturedAt: 1 }).records.map((record) => record.key),
      ['f1'],
      'the allow-list is respected on the fallback path too',
    );
    assert.deepEqual(
      makeSnapshot(cache, { keys: ['absent'], capturedAt: 1 }).records,
      [],
      'a key that is not there captures nothing',
    );
  });
});

describe('restoreSnapshot', () => {
  const build = (records, overrides = {}) =>
    makeSnapshotFromRecords(records, { capturedAt: 5, ...overrides });

  it('stages records beside the cache without emitting anything', async () => {
    const cache = await makeCache();
    const snapshot = build([
      { key: 'a', value: { from: 'snapshot' }, tags: ['t'], storedAt: 10 },
      { key: 'b', value: { from: 'snapshot' }, storedAt: 20 },
    ]);
    cache.set('a', { from: 'cache' }); // live data already present

    const events = [];
    const off = cache.on((event) => events.push(event.type));
    const result = restoreSnapshot(cache, snapshot);
    off();

    assert.deepEqual(events, [], 'a restore must not emit — it is not a write');
    assert.deepEqual(result, { restored: 1, skipped: 1, reason: null });
    assert.deepEqual(cache.keys(), ['a'], 'a restore must not insert anything either');
    assert.equal(cache.peek('a').from, 'cache', 'newer live data wins without a clock comparison');
    assert.equal(readRestored(cache, 'a'), undefined, 'readRestored is overlay-only');
    assert.equal(readRestored(cache, 'b').from, 'snapshot');
    assert.equal(readThrough(cache, 'a').from, 'cache', 'the app reads the cache first');
    assert.equal(readThrough(cache, 'b').from, 'snapshot', 'and falls back to the snapshot');
    assert.deepEqual(restoredKeys(cache), ['b']);
    assert.equal(restoredRecords(cache)[0].key, 'b');
    clearRestored(cache);
    assert.deepEqual(restoredKeys(cache), []);
    assert.equal(readThrough(cache, 'b'), undefined, 'clearRestored drops what was staged');
  });

  it('lets a newer staged record replace an older one, never the reverse', async () => {
    const cache = await makeCache();
    restoreSnapshot(cache, build([{ key: 'b', value: { generation: 1 }, storedAt: 30 }]));
    restoreSnapshot(cache, build([{ key: 'b', value: { generation: 2 }, storedAt: 10 }]));
    assert.equal(
      readRestored(cache, 'b').generation,
      1,
      'an older record must not clobber a newer one',
    );

    restoreSnapshot(cache, build([{ key: 'b', value: { generation: 3 }, storedAt: 40 }]));
    assert.equal(readRestored(cache, 'b').generation, 3, 'a newer record wins');
    clearRestored(cache);
  });

  it('degrades to "no snapshot" for anything it does not understand', async () => {
    const cache = await makeCache();
    assert.deepEqual(restoreSnapshot(cache, null), {
      restored: 0,
      skipped: 0,
      reason: 'malformed',
    });
    assert.deepEqual(restoreSnapshot(cache, { version: SNAPSHOT_VERSION + 1, records: [] }), {
      restored: 0,
      skipped: 0,
      reason: 'unsupported-version',
    });
    assert.deepEqual(restoreSnapshot(cache, { version: SNAPSHOT_VERSION, records: 'nope' }), {
      restored: 0,
      skipped: 0,
      reason: 'malformed',
    });
    assert.deepEqual(restoredKeys(cache), [], 'a refused snapshot stages nothing');
  });

  it('keeps overlays apart: two caches never see each other records', async () => {
    const first = await makeCache();
    const second = await makeCache();
    const snapshot = build([{ key: 'shared', value: { owner: 'first' }, storedAt: 1 }]);

    restoreSnapshot(first, snapshot);
    assert.equal(readRestored(first, 'shared').owner, 'first');
    assert.equal(readRestored(second, 'shared'), undefined, 'the second cache must start empty');
    assert.deepEqual(restoredKeys(second), []);
    clearRestored(first);
    clearRestored(second);
  });
});

describe('overlay eviction', () => {
  const build = (records, overrides = {}) =>
    makeSnapshotFromRecords(records, { capturedAt: 5, ...overrides });

  it('drops the staged record when the cache removes the key', async () => {
    const cache = await makeCache();
    restoreSnapshot(cache, build([{ key: 'k', value: { from: 'snapshot' }, storedAt: 10 }]));
    assert.equal(readThrough(cache, 'k').from, 'snapshot');

    cache.set('k', { from: 'live' });
    assert.equal(readThrough(cache, 'k').from, 'live', 'live data wins while it exists');

    assert.equal(cache.delete('k'), true);
    assert.equal(
      readThrough(cache, 'k'),
      undefined,
      'a delete must not be undone by the staged copy',
    );
    assert.deepEqual(restoredKeys(cache), [], 'the staged record goes with the key');
    clearRestored(cache);
  });

  it('evicts staged copies of an invalidated tag, not only the live keys', async () => {
    const cache = await makeCache();
    cache.set('live-t', { from: 'live' }, { tags: ['t'] });
    restoreSnapshot(
      cache,
      build([
        { key: 'staged-t', value: { from: 'snapshot' }, tags: ['t'] },
        { key: 'staged-other', value: { from: 'snapshot' }, tags: ['other'] },
      ]),
    );

    const removed = cache.invalidateTags('t');
    assert.deepEqual(removed, ['live-t']);
    assert.equal(
      readThrough(cache, 'staged-t'),
      undefined,
      'the tag the app invalidated applies to staged records too',
    );
    assert.equal(readThrough(cache, 'staged-other').from, 'snapshot', 'other tags stay put');
    clearRestored(cache);
  });

  it('evicts on prune once a live write superseded the staged record', async () => {
    const cache = await makeCache();
    restoreSnapshot(cache, build([{ key: 'k', value: { gen: 'snapshot' } }]));
    cache.set('k', { gen: 'live' }, { ttlMs: 1 });
    await tick(5);

    assert.deepEqual(cache.prune(), ['k']);
    assert.equal(readThrough(cache, 'k'), undefined, 'prune drops the staged copy as well');
    clearRestored(cache);
  });

  it('empties the overlay along with the cache on clear', async () => {
    const cache = await makeCache();
    restoreSnapshot(
      cache,
      build([
        { key: 'a', value: 1 },
        { key: 'b', value: 2 },
      ]),
    );
    cache.clear();
    assert.equal(readThrough(cache, 'a'), undefined);
    assert.deepEqual(restoredKeys(cache), []);
  });

  it('evicts records the cache could not announce', async () => {
    const cache = await makeCache();
    restoreSnapshot(
      cache,
      build([
        { key: 'only-staged', value: { from: 'snapshot' } },
        { key: 'staged-t', value: { from: 'snapshot' }, tags: ['t'] },
      ]),
    );

    const events = [];
    const off = cache.on((event) => events.push(event.type));

    assert.equal(cache.delete('only-staged'), false, 'the cache never held the key');
    assert.deepEqual(events, [], 'so there was nothing to announce — the gap this closes');
    assert.equal(
      readThrough(cache, 'only-staged').from,
      'snapshot',
      'still readable until evicted',
    );
    evictRestored(cache, ['only-staged']);
    assert.equal(readThrough(cache, 'only-staged'), undefined);

    assert.deepEqual(cache.invalidateTags('t'), [], 'again: no live key to remove');
    assert.equal(evictRestoredByTags(cache, ['t']), 1, 'staged records carry their tags');
    assert.equal(readThrough(cache, 'staged-t'), undefined);

    assert.deepEqual(events, [], 'explicit eviction writes nothing to the event bus');
    off();
    clearRestored(cache);
  });

  it('attaches one removal listener per overlay and lets go when empty', () => {
    const attached = [];
    const fake = {
      has: () => false,
      peek: () => undefined,
      on(listener) {
        attached.push(listener);
        return () => {
          const index = attached.indexOf(listener);
          if (index >= 0) attached.splice(index, 1);
        };
      },
    };
    const snapshot = build([{ key: 'a', value: 1 }]);

    restoreSnapshot(fake, snapshot);
    restoreSnapshot(fake, snapshot);
    assert.equal(attached.length, 1, 'a second restore must not stack a second listener');

    clearRestored(fake);
    assert.equal(attached.length, 0, 'clearRestored detaches what it forgets');

    restoreSnapshot(fake, snapshot);
    assert.equal(attached.length, 1, 'a restore after a clear re-attaches');
    evictRestored(fake, ['a']);
    assert.equal(attached.length, 0, 'the last record going releases the listener too');
  });

  it('still restores and reads on a cache with no event surface', () => {
    const bare = { has: () => false, peek: () => undefined };
    restoreSnapshot(bare, build([{ key: 'a', value: 1 }]));

    assert.equal(readThrough(bare, 'a'), 1);
    assert.equal(readRestored(bare, 'a'), 1);
    assert.deepEqual(restoredKeys(bare), ['a']);
    clearRestored(bare);
    assert.equal(readThrough(bare, 'a'), undefined);
  });

  it('keeps the async state machine in step with the overlay', async () => {
    const cache = await makeCache();
    restoreSnapshot(cache, build([{ key: 'a', value: { n: 1 } }]));

    assert.equal(
      readAsyncState(cache, 'a').status,
      'ready',
      'the value is readable, so it is ready',
    );
    assert.deepEqual(readAsyncState(cache, 'a').value, { n: 1 });
    assert.equal(readAsyncState(cache, 'missing').status, 'pending');

    cache.delete('a'); // never resident: no event, so eviction is explicit
    evictRestored(cache, ['a']);
    assert.equal(
      readAsyncState(cache, 'a').status,
      'pending',
      'once the overlay is empty, every read path agrees there is nothing',
    );
    clearRestored(cache);
  });
});
