/** 0.5.0-beta.2 devtools-react: store lifecycle, paging, gates and cleanup. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DevtoolsStore,
  isDevtoolsEnabled,
  matchesShortcut,
  withConfirmation,
} from '../dist/index.js';

/** A mutable structural double with an observable listener count and optional scan(). */
function fakeCache(options = {}) {
  const values = new Map();
  const listeners = new Set();
  const stats = {
    hits: 3,
    misses: 1,
    evictions: 2,
    expirations: 1,
    invalidations: 0,
    size: 0,
    capacity: 100,
    hitRate: 0.75,
  };
  const persistence = {
    stats: () => ({ enabled: true, pending: 0, flushes: 2, recordsWritten: 10, errors: 0 }),
    enabled: true,
    generation: '',
    flush: async () => {},
    clear: async () => {},
    hydrate: async () => {},
    rotate: async () => {},
    ...(options.scan ? { scan: options.scan } : {}),
  };
  const cache = {
    listenerCount: () => listeners.size,
    onCalls: 0,
    fire(type, key) {
      for (const listener of [...listeners]) listener({ type, key });
    },
    on(listener) {
      cache.onCalls += 1;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    off(listener) {
      listeners.delete(listener);
    },
    stats: () => ({ ...stats, size: values.size }),
    size: () => values.size,
    capacity: () => 100,
    keys: () => [...values.keys()],
    entry: (key) => values.get(key),
    entries: () => {
      if (options.entriesThrows) throw new Error('entries() must never be called by the panel');
      return [...values.values()];
    },
    ttl: (key) => values.get(key)?.ttlMs ?? null,
    tagsOf: (key) => values.get(key)?.tags ?? [],
    peek: (key) => values.get(key)?.value,
    set(key, value, meta = {}) {
      values.set(key, { key, value, ttlMs: meta.ttlMs ?? null, tags: meta.tags ?? [] });
    },
    setRaw(key, row) {
      values.set(key, row);
    },
    delete: (key) => values.delete(key),
    clear: () => values.clear(),
    invalidateTags: () => [],
    prune: () => [],
    touch: () => true,
    resetStats: () => {},
    ...(options.persistence === false ? {} : { persistence }),
  };
  return cache;
}

function row(key, extra = {}) {
  return {
    key,
    tags: [],
    ttlMs: null,
    expiresAt: null,
    storedAt: 0,
    size: 10,
    ...extra,
  };
}

describe('gates', () => {
  it('an explicit enabled always wins over the automatic gate', () => {
    assert.equal(isDevtoolsEnabled(true), true);
    assert.equal(isDevtoolsEnabled(false), false);
    // Node has no `import.meta.env`, so the default is the development answer.
    assert.equal(isDevtoolsEnabled(), true);
  });

  it('matches only the exact declared shortcut modifiers', () => {
    // `mod` is Meta on Apple platforms and Control elsewhere — derive the expected
    // modifier from the same environment the implementation sees.
    const platform =
      typeof navigator === 'undefined'
        ? ''
        : ((navigator.platform ?? '') + ' ' + (navigator.userAgent ?? '')).toLowerCase();
    const apple = /mac|iphone|ipad|ipod/.test(platform);
    const event = (patch = {}) => ({
      key: 'k',
      ctrlKey: !apple,
      metaKey: apple,
      shiftKey: true,
      altKey: false,
      ...patch,
    });
    assert.equal(matchesShortcut(event(), 'mod+shift+k'), true);
    assert.equal(matchesShortcut(event({ key: 'K' }), 'mod+shift+k'), true);
    assert.equal(matchesShortcut(event({ key: 'j' }), 'mod+shift+k'), false);
    assert.equal(matchesShortcut(event({ shiftKey: false }), 'mod+shift+k'), false);
    assert.equal(matchesShortcut(event({ altKey: true }), 'mod+shift+k'), false);
    assert.equal(
      matchesShortcut(event({ ctrlKey: !apple, metaKey: apple ? false : true }), 'mod+shift+k'),
      false,
    );
    // A literal `meta` is not the same as `mod`: it only matches where mod is Meta.
    assert.equal(matchesShortcut(event(), 'meta+shift+k'), apple);
    assert.equal(matchesShortcut(event(), ''), false);
  });

  it('withConfirmation runs only approved actions and lets failures through', async () => {
    let calls = 0;
    withConfirmation(
      'sure?',
      () => {
        calls += 1;
      },
      () => true,
    );
    withConfirmation(
      'sure?',
      () => {
        calls += 1;
      },
      () => false,
    );
    assert.equal(calls, 1);
    withConfirmation(
      undefined,
      () => {
        calls += 1;
      },
      () => false,
    );
    assert.equal(calls, 2);
    await assert.rejects(
      withConfirmation(undefined, () => Promise.reject(new Error('boom'))),
      /boom/,
    );
  });
});

describe('DevtoolsStore', () => {
  it('attaches nothing at all when disabled', () => {
    const cache = fakeCache();
    const store = new DevtoolsStore({ enabled: false });
    assert.equal(store.attach(cache), '');
    assert.equal(cache.onCalls, 0);
    assert.deepEqual(store.getState().caches, []);
    store.dispose();
  });

  it('does not resurrect a stale snapshot after the panel is disabled', async () => {
    const cache = fakeCache();
    const store = new DevtoolsStore({ refreshMs: 10 });
    store.attach(cache);
    store.configure({ enabled: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const state = store.getState();
    assert.deepEqual(state.caches, []);
    assert.equal(state.snapshot, null, 'the in-flight refresh cannot resurrect a view');
    assert.equal(state.actions, null, 'the in-flight refresh cannot resurrect an action bundle');
    assert.equal(state.loading, false);
    store.dispose();
  });

  it('follows snapshots, events and selection, then disposes cleanly', async () => {
    const first = fakeCache();
    const second = fakeCache();
    first.set('user:1', { name: 'Ada' }, { tags: ['user'] });
    const store = new DevtoolsStore({ refreshMs: 10, maxEntries: 10 });
    const changes = [];
    const unsub = store.subscribe(() => changes.push(store.getState()));

    const firstId = store.attach(first, { label: 'first' });
    await store.refresh();
    assert.ok(firstId);
    assert.equal(first.listenerCount(), 1);
    let state = store.getState();
    assert.equal(state.caches.length, 1);
    assert.equal(state.selected?.label, 'first');
    assert.ok(state.snapshot);
    assert.ok(state.actions, 'actions are bound to the selected cache');
    assert.equal(state.rows.length, 1, 'no scan() means the bounded snapshot supplies rows');
    assert.equal(state.rows[0].key, 'user:1');
    assert.equal(state.nextCursor, null);

    const secondId = store.attach(second);
    await store.refresh();
    state = store.getState();
    assert.equal(state.caches.length, 2);
    assert.equal(store.detach(secondId), 1);
    state = store.getState();
    assert.equal(state.caches.length, 1);
    assert.equal(state.selected?.cacheId, firstId);
    assert.equal(second.listenerCount(), 0);

    first.fire('set', 'user:2');
    state = store.getState();
    assert.equal(state.events.at(-1)?.key, 'user:2');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(changes.length > 2, 'the debounced refresh emitted a new state');

    store.dispose();
    assert.equal(first.listenerCount(), 0);
    const count = changes.length;
    first.fire('set', 'user:3');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(changes.length, count, 'a disposed store never emits again');
    unsub();
  });

  it('coalesces an event burst into one rebuild on the default cadence', async () => {
    const cache = fakeCache();
    const store = new DevtoolsStore(); // no refreshMs: the 250 ms default window
    store.attach(cache);
    await store.refresh();

    // Count rebuilds where they happen: every snapshot asks the cache for stats.
    const stats = cache.stats;
    let rebuilds = 0;
    cache.stats = () => {
      rebuilds += 1;
      return stats();
    };

    for (let i = 0; i < 5; i += 1) cache.fire('set', `burst:${i}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(rebuilds, 1, 'five events in one window produce exactly one rebuild');

    cache.fire('set', 'after-the-window');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(rebuilds, 2, 'the next window rebuilds once more');
    store.dispose();
  });

  it('a refresh superseded mid-build never emits the stale cache view', async () => {
    const first = fakeCache();
    for (let index = 0; index < 200; index += 1) first.set(`bulk:${index}`, { index });
    const second = fakeCache();
    second.set('note', 'hi');
    const store = new DevtoolsStore();
    const firstId = store.attach(first, { label: 'first' });
    const secondId = store.attach(second, { label: 'second' });
    await store.refresh(); // selected cache is still 'first'

    const labels = [];
    store.subscribe(() => labels.push(store.getState().snapshot?.payload.label ?? null));

    // The 200-row rebuild spills into idle slices; the selection moves while it runs.
    const superseded = store.refresh();
    store.select(secondId);
    await superseded;
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(store.getState().snapshot?.payload.label, 'second');
    assert.ok(labels.includes('second'), "the new selection's view landed");
    const afterSecond = labels.slice(labels.lastIndexOf('second') + 1);
    assert.deepEqual(
      afterSecond.filter((label) => label === 'first'),
      [],
      'the superseded build never emitted its stale view afterwards',
    );
    store.dispose();
  });

  it('reads metadata pages from scan() and never calls entries()', async () => {
    const calls = [];
    const cache = fakeCache({
      entriesThrows: true,
      scan: async (_filter, options) => {
        calls.push(options);
        if (options.cursor === undefined) {
          return { rows: [row('a'), row('b')], nextCursor: 'b', truncated: true };
        }
        return { rows: [row('c')], nextCursor: null, truncated: false };
      },
    });
    const store = new DevtoolsStore({ maxEntries: 2 });
    store.attach(cache); // attaching refreshes on its own
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      store.getState().rows.map((item) => item.key),
      ['a', 'b'],
    );
    assert.equal(store.getState().nextCursor, 'b');
    await store.loadMore();
    assert.deepEqual(
      store.getState().rows.map((item) => item.key),
      ['a', 'b', 'c'],
    );
    assert.equal(store.getState().nextCursor, null);
    assert.deepEqual(calls, [{ limit: 2 }, { cursor: 'b', limit: 2 }]);
    store.dispose();
  });

  it('commit() flushes a pending write before re-reading a disk page', async () => {
    // Reproduces the real timing: core schedules even "immediate" flushes on a timer, so a
    // scan right after set() sees the old disk. A plain refresh() therefore showed stale
    // rows — and cancelled the event's debounced refresh that would have caught up.
    const disk = new Map();
    const cache = fakeCache({
      scan: async () => ({ rows: [...disk.values()], nextCursor: null, truncated: false }),
    });
    cache.persistence.flush = async () => {
      disk.set('default\0user:1', row('user:1'));
    };
    const store = new DevtoolsStore({ maxEntries: 10 });
    store.attach(cache);
    await store.refresh();
    assert.equal(store.getState().rows.length, 0);

    await store.commit(() => cache.set('user:1', 'value'));
    assert.deepEqual(
      store.getState().rows.map((item) => item.key),
      ['user:1'],
    );
    store.dispose();
  });

  it('reports a read-only cache as an error instead of throwing at render', async () => {
    const readonly = fakeCache();
    delete readonly.set;
    delete readonly.delete;
    delete readonly.clear;
    const store = new DevtoolsStore();
    store.attach(readonly);
    await store.refresh();
    const state = store.getState();
    assert.match(state.error ?? '', /actions need a mutable cache/);
    assert.equal(state.actions, null);
    store.dispose();
  });

  it('turning the panel off detaches every listener', () => {
    const cache = fakeCache();
    const store = new DevtoolsStore();
    store.attach(cache);
    assert.equal(cache.listenerCount(), 1);
    store.configure({ enabled: false });
    assert.equal(cache.listenerCount(), 0);
    assert.equal(store.getState().caches.length, 0);
    store.dispose();
  });

  it('release() keeps the store usable for StrictMode remounts, dispose() does not', async () => {
    const cache = fakeCache();
    const store = new DevtoolsStore();
    store.attach(cache);
    store.release();
    assert.equal(cache.listenerCount(), 0);
    store.attach(cache);
    assert.equal(cache.listenerCount(), 1, 're-attach works after release()');
    store.dispose();
    assert.equal(store.attach(cache), '');
    assert.equal(store.disposed, true);
  });
});
