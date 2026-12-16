/**
 * The shared async state machine — the table that keeps eviction and invalidation from
 * drifting apart per framework.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  errorState,
  isBlazeAsyncState,
  pendingState,
  readAsyncState,
  readyState,
  reduceAsyncState,
  sameAsyncState,
} from '@blaze-cache/integration-core';

import { makeCache, obj } from './support.mjs';

/** The events that mean "the data is gone". */
const GONE = [
  { type: 'invalidate', keys: ['k'], tags: ['t'] },
  { type: 'delete', key: 'k' },
  { type: 'remote-delete', key: 'k' },
  { type: 'expire', key: 'k', value: 'v' },
  { type: 'prune', keys: ['k'] },
  { type: 'clear' },
  { type: 'remote-clear' },
];

describe('state constructors', () => {
  it('pending is interned and frozen', () => {
    assert.equal(pendingState(), pendingState(), 'the shared pending instance must be stable');
    assert.ok(Object.isFrozen(pendingState()));
    assert.deepEqual(pendingState(), { status: 'pending' });
  });

  it('stale is only present when it is true', () => {
    assert.deepEqual(readyState('v'), { status: 'ready', value: 'v' });
    assert.deepEqual(readyState('v', true), { status: 'ready', value: 'v', stale: true });
    assert.deepEqual(errorState(new Error('x')).status, 'error');
  });

  it('isBlazeAsyncState checks the discriminator only', () => {
    assert.ok(isBlazeAsyncState({ status: 'pending' }));
    assert.ok(isBlazeAsyncState({ status: 'ready', value: undefined }));
    assert.ok(!isBlazeAsyncState(null));
    assert.ok(!isBlazeAsyncState([]));
    assert.ok(!isBlazeAsyncState({ status: 'loading' }));
  });

  it('sameAsyncState compares what a consumer can read', () => {
    assert.ok(sameAsyncState(readyState('v'), readyState('v')));
    assert.ok(!sameAsyncState(readyState('v'), readyState('v', true)));
    assert.ok(!sameAsyncState(readyState('v'), readyState('w')));
    assert.ok(sameAsyncState(pendingState(), pendingState()));
    const error = new Error('x');
    assert.ok(sameAsyncState(errorState(error), errorState(error)));
    assert.ok(!sameAsyncState(errorState(error), errorState(new Error('x'))));
  });
});

describe('reduceAsyncState', () => {
  it('eviction keeps the value and flags it stale', () => {
    const value = obj('v');
    const next = reduceAsyncState(readyState(value), { type: 'evict', key: 'k', value });
    assert.equal(next.status, 'ready');
    assert.equal(next.value, value, 'eviction must keep the live reference');
    assert.equal(next.stale, true);
  });

  it('eviction of a value already stale is a no-op (same reference)', () => {
    const state = readyState('v', true);
    assert.equal(reduceAsyncState(state, { type: 'evict', key: 'k', value: 'v' }), state);
    assert.equal(
      reduceAsyncState(pendingState(), { type: 'evict', key: 'k', value: 'v' }),
      pendingState(),
    );
    assert.equal(
      reduceAsyncState(errorState('e'), { type: 'evict', key: 'k', value: 'v' }).status,
      'error',
    );
  });

  it('every "the data is gone" event drops to pending with no value', () => {
    for (const event of GONE) {
      const next = reduceAsyncState(readyState(obj('v')), event);
      assert.equal(next.status, 'pending', `${event.type} must clear the value`);
      assert.ok(!('value' in next), `${event.type} left a value behind`);
      assert.ok(!('stale' in next), `${event.type} left a stale flag behind`);
    }
  });

  it('a write lands on the fresh value when a reader is supplied', () => {
    const fresh = obj('fresh');
    const held = obj('held');
    const next = reduceAsyncState(readyState(held), { type: 'set', key: 'k' }, () => fresh);
    assert.equal(next.status, 'ready');
    assert.equal(next.value, fresh, 'the write transition must re-read, not keep the old value');
    assert.ok(next.stale !== true);

    const gone = reduceAsyncState(readyState(held), { type: 'set', key: 'k' }, () => undefined);
    assert.equal(gone.status, 'pending', 'a write whose value is already gone cannot be ready');
  });

  it('a write without a reader flags the held value stale rather than inventing one', () => {
    const held = obj('held');
    const next = reduceAsyncState(readyState(held), { type: 'touch', key: 'k' });
    assert.equal(next.status, 'ready');
    assert.equal(next.value, held);
    assert.equal(next.stale, true);
    assert.equal(reduceAsyncState(pendingState(), { type: 'touch', key: 'k' }), pendingState());
  });

  it('keyless remote events keep the value and flag it stale', () => {
    for (const type of ['remote-invalidate', 'remote-rotate']) {
      const held = obj('held');
      const next = reduceAsyncState(readyState(held), { type });
      assert.equal(next.status, 'ready', `${type} must not clear a value it cannot attribute`);
      assert.equal(next.value, held);
      assert.equal(next.stale, true, `${type} must signal a broad revalidate`);
    }
  });

  it('reads never change state', () => {
    const ready = readyState('v');
    assert.equal(reduceAsyncState(ready, { type: 'hit', key: 'k', value: 'v' }), ready);
    assert.equal(reduceAsyncState(ready, { type: 'miss', key: 'k' }), ready);
    assert.equal(reduceAsyncState(pendingState(), { type: 'miss', key: 'k' }), pendingState());
  });

  it('an event type added after this build means "something may have moved"', () => {
    const ready = readyState('v');
    const next = reduceAsyncState(ready, { type: 'made-up-type', key: 'k' });
    assert.equal(next.status, 'ready');
    assert.equal(next.stale, true, 'unknown events must revalidate, never be silently ignored');
    assert.equal(
      reduceAsyncState(pendingState(), { type: 'made-up-type', key: 'k' }),
      pendingState(),
    );
  });
});

describe('readAsyncState', () => {
  it('is side-effect free and reports the cache as it stands', async () => {
    const cache = await makeCache();
    const key = 'async:read';
    const value = obj('v');

    const before = readAsyncState(cache, key);
    assert.equal(before.status, 'pending');
    assert.equal(readAsyncState(cache, key), pendingState(), 'pending must be the shared instance');
    assert.deepEqual(cache.stats().hits, 0, 'reading state must not move the hit rate');

    cache.set(key, value);
    const after = readAsyncState(cache, key);
    assert.equal(after.status, 'ready');
    assert.equal(after.value, value, 'the live reference, never a copy');
    assert.equal(cache.stats().hits, 0, 'still no hit recorded — it used peek, not get');
    assert.notEqual(after, readAsyncState(cache, key), 'ready returns a fresh object: hold it');
  });
});
