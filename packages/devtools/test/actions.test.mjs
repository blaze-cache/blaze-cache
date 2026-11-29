/** 0.5.0-beta.2 action-layer tests: parsing, forwarding, safety and error contracts. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { attach, createActions, dispose, parseActionValue } from '../dist/index.js';

/**
 * A mutable structural double: records every call, and deliberately counts reads through
 * `get()` so a test can prove the action layer never takes the hit-recording path.
 */
function mutableCache(extra = {}) {
  const values = new Map();
  const calls = { set: [], delete: [], clear: [], invalidate: [], prune: [], touch: [], reset: 0 };
  let reads = 0;
  let hitReads = 0;
  const persistence =
    extra.persistence === null
      ? undefined
      : {
          stats: () => ({ enabled: true }),
          enabled: true,
          generation: '',
          flushed: 0,
          hydrated: 0,
          rotated: [],
          async flush() {
            this.flushed += 1;
          },
          async hydrate() {
            this.hydrated += 1;
          },
          async rotate(generation) {
            this.rotated.push(generation);
          },
        };
  const cache = {
    calls,
    readCalls: () => reads,
    hitReadCalls: () => hitReads,
    on: (listener) => {
      cache.listeners.add(listener);
      return () => cache.listeners.delete(listener);
    },
    listeners: new Set(),
    stats: () => ({
      hits: 3,
      misses: 1,
      evictions: 0,
      expirations: 0,
      invalidations: 0,
      size: values.size,
      capacity: 100,
      hitRate: 0.75,
    }),
    size: () => values.size,
    capacity: () => 100,
    keys: () => [...values.keys()],
    entry: (key) => values.get(key),
    entries: () => [...values.values()],
    ttl: (key) => values.get(key)?.ttlMs,
    tagsOf: (key) => values.get(key)?.tags ?? [],
    peek: (key) => {
      reads += 1;
      return values.get(key)?.value;
    },
    set(key, value, options) {
      calls.set.push({ key, value, options });
      values.set(key, { key, value, ttlMs: options?.ttlMs ?? null, tags: options?.tags ?? [] });
    },
    delete(key) {
      calls.delete.push(key);
      return values.delete(key);
    },
    clear() {
      calls.clear.push(true);
      values.clear();
    },
    invalidateTags(...tags) {
      calls.invalidate.push(tags);
      return ['a', 'b'];
    },
    prune() {
      calls.prune.push(true);
      return ['expired'];
    },
    touch(key, options) {
      calls.touch.push({ key, options });
      return values.has(key);
    },
    resetStats() {
      calls.reset += 1;
    },
    ...(persistence === undefined ? {} : { persistence }),
    ...extra.fields,
  };
  // `get()` exists but must never be the path actions read through — it is the
  // hit-recording method on a real cache.
  cache.get = (key) => {
    hitReads += 1;
    reads += 1;
    return values.get(key)?.value;
  };
  return cache;
}

describe('parseActionValue', () => {
  it('parses complete JSON in auto mode and falls back to raw text', () => {
    assert.deepEqual(parseActionValue('{"a":1}'), { a: 1 });
    assert.deepEqual(parseActionValue('[1,2]'), [1, 2]);
    assert.equal(parseActionValue('42'), 42);
    assert.equal(parseActionValue('true'), true);
    assert.equal(parseActionValue('null'), null);
    assert.equal(parseActionValue('Ada Lovelace'), 'Ada Lovelace');
    assert.equal(parseActionValue('{"broken":'), '{"broken":');
  });

  it('rejects invalid JSON only when json was asked for, and never parses in text mode', () => {
    assert.throws(
      () => parseActionValue('not json', 'json'),
      /\[blaze-cache\/devtools\] set\(\): value is not valid JSON/,
    );
    assert.deepEqual(parseActionValue('{"a":1}', 'text'), '{"a":1}');
    assert.equal(parseActionValue('42', 'text'), '42');
  });

  it('refuses a non-string value with a TypeError', () => {
    assert.throws(() => parseActionValue({ nested: true }), TypeError);
  });

  it('text mode stores plain text verbatim; json mode explains how to fix it', () => {
    const cache = mutableCache();
    const actions = createActions(cache);
    actions.set('note', 'nothing special', { parse: 'text' });
    assert.equal(cache.calls.set[0].value, 'nothing special');
    assert.throws(
      () => actions.set('note', 'nothing special', { parse: 'json' }),
      /Choose parse "text" \(or "auto"\)/,
    );
    assert.equal(cache.calls.set.length, 1, 'a rejected parse never reaches the cache');
  });
});

describe('createActions', () => {
  it('refuses a read-only cache with one clear setup error', () => {
    const readOnly = { on: () => () => {}, stats: () => ({}) };
    assert.throws(
      () => createActions(readOnly),
      /\[blaze-cache\/devtools\] actions need a mutable cache/,
    );
  });

  it('parses and forwards set() with TTL and tags untouched', () => {
    const cache = mutableCache();
    const actions = createActions(cache);
    actions.set('user:1', '{"name":"Ada"}', { ttlMs: 5000, tags: ['user'] });
    assert.deepEqual(cache.calls.set[0], {
      key: 'user:1',
      value: { name: 'Ada' },
      options: { ttlMs: 5000, tags: ['user'] },
    });
    actions.set('greeting', 'hello');
    assert.deepEqual(cache.calls.set[1], { key: 'greeting', value: 'hello', options: {} });
  });

  it('reads through peek semantics — get() never records a hit', () => {
    const cache = mutableCache();
    cache.set('user:1', { name: 'Ada' });
    const actions = createActions(cache);
    assert.deepEqual(actions.get('user:1'), { name: 'Ada' });
    assert.deepEqual(actions.peek('user:1'), { name: 'Ada' });
    assert.equal(cache.readCalls(), 2, 'both reads go through peek()');
    assert.equal(cache.hitReadCalls(), 0, 'the hit-recording get() is never reached');
  });

  it('falls back to entry().value when the cache exposes no peek()', () => {
    const cache = mutableCache({ fields: { peek: undefined } });
    cache.set('user:1', { name: 'Ada' });
    const actions = createActions(cache);
    assert.equal(actions.get('user:1').name, 'Ada');
  });

  it('summarizes for a UI, redacts sensitive keys and survives hostile values', () => {
    const cache = mutableCache();
    cache.set('user:1', { name: 'Ada' });
    cache.set('authorization', 'Bearer secret');
    const actions = createActions(cache);

    assert.equal(actions.summary('user:1').kind, 'object');
    assert.deepEqual(actions.summary('authorization'), { kind: 'redacted' });
    assert.equal(actions.summary('missing-key').kind, 'undefined');

    // A getter that throws must not reach the panel: the read path is isolated.
    const hostile = createActions({
      ...cache,
      peek: () => {
        throw new Error('boom');
      },
    });
    assert.deepEqual(hostile.summary('user:1'), { kind: 'unsupported' });
  });

  it('forwards every mutating action and its result', () => {
    const cache = mutableCache();
    cache.set('user:1', { name: 'Ada' });
    cache.set('expired', 'value');
    const actions = createActions(cache);

    assert.equal(actions.delete('user:1'), true);
    assert.equal(actions.delete('user:404'), false);
    assert.deepEqual(cache.calls.delete, ['user:1', 'user:404']);

    assert.deepEqual(actions.invalidateTags('user', 'stale'), ['a', 'b']);
    assert.deepEqual(cache.calls.invalidate, [['user', 'stale']]);

    assert.deepEqual(actions.prune(), ['expired']);
    cache.set('user:1', { name: 'Ada' }); // re-added by the delete round above
    assert.equal(actions.touch('user:1', { ttlMs: 1000 }), true);
    assert.equal(actions.touch('user:404'), false);
    assert.deepEqual(cache.calls.touch[0], { key: 'user:1', options: { ttlMs: 1000 } });

    actions.resetStats();
    assert.equal(cache.calls.reset, 1);

    actions.clear();
    assert.equal(cache.size(), 0);
    assert.deepEqual(cache.calls.clear, [true]);
  });

  it('rejects persistence actions with a clear message when persistence is absent', async () => {
    const cache = mutableCache({ persistence: null });
    const actions = createActions(cache);
    for (const [name, run] of [
      ['flush', () => actions.flush()],
      ['hydrate', () => actions.hydrate()],
      ['rotate', () => actions.rotate('gen-2')],
    ]) {
      await assert.rejects(
        run,
        new RegExp(`\\[blaze-cache/devtools\\] ${name}\\(\\) is unavailable`),
      );
    }
  });

  it('rejects when persistence exposes stats only — a read-only control is not enough', async () => {
    const cache = mutableCache({
      persistence: null,
      fields: { persistence: { stats: () => ({}) } },
    });
    const actions = createActions(cache);
    await assert.rejects(() => actions.flush(), /without persistence/);
  });

  it('rejects when the control reports persistence as disabled', async () => {
    // Every real `BlazeCache` carries the control; `enabled: false` (created with
    // `persistence: false`) is what separates "no storage" from "storage attached".
    const cache = mutableCache({
      persistence: null,
      fields: {
        persistence: {
          stats: () => ({}),
          enabled: false,
          flush: async () => {},
          hydrate: async () => {},
          rotate: async () => {},
        },
      },
    });
    const actions = createActions(cache);
    await assert.rejects(() => actions.flush(), /persistence is disabled/);
    await assert.rejects(() => actions.hydrate(), /persistence is disabled/);
    await assert.rejects(() => actions.rotate('gen-2'), /persistence is disabled/);
  });

  it('delegates flush, hydrate and rotate to the persistence control', async () => {
    const cache = mutableCache();
    const actions = createActions(cache);
    await actions.flush();
    await actions.hydrate();
    await actions.rotate('gen-2');
    const control = cache.persistence;
    assert.equal(control.flushed, 1);
    assert.equal(control.hydrated, 1);
    assert.deepEqual(control.rotated, ['gen-2']);
  });
});

describe('handle.actions()', () => {
  it('returns one stable bundle per cache and keeps working after detach', () => {
    dispose();
    const cache = mutableCache();
    cache.set('user:1', 'value');
    const handle = attach(cache);
    const bundle = handle.actions();
    assert.equal(handle.actions(), bundle, 'identity is stable across calls');
    assert.equal(bundle, handle.actions());
    assert.deepEqual(bundle.get('user:1'), 'value');

    handle.detach();
    // Actions are a capability of the cache, not of the observer: detaching stops the
    // feed, not the panel's ability to mutate what it is pointed at.
    assert.equal(handle.actions(), bundle);
    bundle.delete('user:1');
    assert.equal(cache.size(), 0);
    dispose();
  });
});
