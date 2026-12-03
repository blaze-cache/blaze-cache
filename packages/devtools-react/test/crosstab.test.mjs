/**
 * Stage 3 item 1, the store half: two `DevtoolsStore`s over one injected channel act
 * like two tabs. The bus is the same structural fake the devtools package tests use —
 * same name = same lane, no self-delivery, structured clone on the wire — and every
 * store gets an explicit `tabId`, because in one process the shared per-tab `TAB_ID`
 * would make them hear nothing from each other.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { DevtoolsStore } from '../dist/index.js';

/** A bus of structurally-BroadcastChannel endpoints; `name` selects the lane. */
function makeChannelFactory() {
  const live = [];
  return (name) => {
    const channel = {
      name,
      onmessage: null,
      postMessage(message) {
        for (const peer of [...live]) {
          if (peer === channel || peer.name !== name || peer.onmessage === null) continue;
          peer.onmessage({ data: structuredClone(message) });
        }
      },
      close() {
        const index = live.indexOf(channel);
        if (index >= 0) live.splice(index, 1);
      },
    };
    live.push(channel);
    return channel;
  };
}

/** A mutable structural double (same shape the store suite uses). */
function fakeCache() {
  const values = new Map();
  const listeners = new Set();
  const cache = {
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stats: () => ({
      hits: 0,
      misses: 0,
      evictions: 0,
      expirations: 0,
      invalidations: 0,
      size: values.size,
      capacity: 100,
      hitRate: 0,
    }),
    size: () => values.size,
    capacity: () => 100,
    keys: () => [...values.keys()],
    entry: (key) => values.get(key),
    entries: () => [...values.values()],
    ttl: (key) => values.get(key)?.ttlMs ?? null,
    tagsOf: (key) => values.get(key)?.tags ?? [],
    peek: (key) => values.get(key)?.value,
    set(key, value, meta = {}) {
      values.set(key, { key, value, ttlMs: meta.ttlMs ?? null, tags: meta.tags ?? [] });
    },
    delete: (key) => values.delete(key),
    clear: () => values.clear(),
    invalidateTags: () => [],
    prune: () => [],
    touch: () => true,
    resetStats: () => {},
    persistence: {
      enabled: false,
      stats: () => ({ enabled: false, namespace: 'app' }),
      flush: async () => {},
    },
  };
  return cache;
}

const CHANNEL = 'blaze-cache:devtools:app';
let seq = 0;
const store = (bus, options = {}) =>
  new DevtoolsStore({
    crossTab: { namespace: 'app', channel: bus(CHANNEL), tabId: `tab-${++seq}`, ...options },
  });

describe('cross-tab store aggregation', () => {
  it('announces attached caches and lists the other tab with its summary', async () => {
    const bus = makeChannelFactory();
    const a = store(bus);
    const b = store(bus);

    const cacheA = fakeCache();
    cacheA.set('user:1', { name: 'ada' });
    a.attach(cacheA, { label: 'primary' });
    b.attach(fakeCache(), { label: 'mine' });
    await delay(10);

    const heard = b.getState().tabs;
    assert.equal(heard.length, 1, 'b hears a and nothing else');
    assert.equal(heard[0].caches[0].label, 'primary');
    assert.ok(heard[0].snapshot, 'a summary arrived on the refresh cadence');
    assert.equal(heard[0].snapshot.payload.size, 1);
    assert.ok(heard[0].seenAt > 0, 'the last-heard time is tracked');

    const back = a.getState().tabs;
    assert.equal(back.length, 1, 'a hears b back');
    assert.equal(back[0].caches[0].label, 'mine');

    a.release();
    b.release();
  });

  it('switches the whole view to a remote tab and back', async () => {
    const bus = makeChannelFactory();
    const a = store(bus);
    const b = store(bus);

    const cacheA = fakeCache();
    cacheA.set('user:1', { name: 'ada' });
    a.attach(cacheA, { label: 'primary' });
    b.attach(fakeCache(), { label: 'mine' });
    await delay(10);

    const remote = b.getState().tabs[0];
    b.selectTab(remote.tabId);
    const viewing = b.getState();
    assert.equal(viewing.targetTab, remote.tabId);
    assert.equal(viewing.snapshot?.payload.size, 1, 'the remote summary is on screen');
    assert.ok(viewing.actions, 'a remote action bundle is exposed');
    assert.equal(viewing.nextCursor, null, 'no local load-more against a remote tab');
    assert.equal(viewing.caches.length, 1, 'the local selector still lists local caches');

    b.selectTab(null);
    assert.equal(b.getState().targetTab, null);
    assert.equal(b.getState().snapshot, null, 'the remote view is cleared immediately');
    await delay(10);
    assert.equal(b.getState().snapshot?.payload.label, 'mine', 'the local view came back');

    a.release();
    b.release();
  });

  it('routes a mutation to the addressed tab and serves reads from its summary', async () => {
    const bus = makeChannelFactory();
    const a = store(bus);
    const b = store(bus);

    const cacheA = fakeCache();
    cacheA.set('user:1', { name: 'ada' });
    a.attach(cacheA, { label: 'primary' });
    b.attach(fakeCache(), { label: 'mine' });
    await delay(10);

    const remoteTabId = b.getState().tabs[0].tabId;
    b.selectTab(remoteTabId);
    const remoteActions = b.getState().actions;
    assert.ok(remoteActions);

    // A summary read works — value-free, straight from the received snapshot.
    assert.equal(remoteActions.summary('user:1').kind, 'object');
    assert.throws(() => remoteActions.get('user:1'), /never crosses tabs/);
    assert.throws(() => remoteActions.peek('user:1'), /never crosses tabs/);

    // A mutation crosses as an addressed action and runs on a's own store.
    remoteActions.clear();
    await delay(20);
    assert.deepEqual(cacheA.keys(), [], 'the addressed clear ran in tab a');
    assert.equal(b.getState().targetTab, remoteTabId, 'the remote view survives');
    assert.deepEqual(b.getState().tabs[0].tabId, remoteTabId, 'the tab is still tracked');

    a.release();
    b.release();
  });

  it('drops the remote view when its tab leaves, and counts a capped overflow', async () => {
    const bus = makeChannelFactory();
    const a = store(bus);
    const listener = store(bus, { maxTabs: 1 });

    a.attach(fakeCache(), { label: 'first' });
    await delay(10);
    const remote = listener.getState().tabs[0];
    assert.ok(remote, 'the listener tracks the first tab');
    listener.selectTab(remote.tabId);
    assert.equal(listener.getState().targetTab, remote.tabId);

    // A second tab arrives beyond maxTabs: counted, never queued.
    const overflow = store(bus);
    overflow.attach(fakeCache(), { label: 'second' });
    await delay(10);
    assert.equal(listener.getState().hiddenTabs, 1, 'the "N more tabs" note is fed');
    assert.equal(
      listener.getState().tabs.some((tab) => tab.caches[0]?.label === 'second'),
      false,
      'the capped tab is never tracked',
    );

    // a leaves: the view that pointed at it falls back to this tab.
    a.release();
    await delay(10);
    assert.equal(listener.getState().targetTab, null, 'a departed tab cannot stay selected');
    assert.equal(listener.getState().tabs.length, 0);

    // With no local caches to fall back to there is no follow-up refresh, so the departed
    // tab's view must be dropped outright — not linger as snapshot/rows/actions.
    const left = listener.getState();
    assert.equal(left.snapshot, null, 'the departed tab snapshot does not survive the leave');
    assert.deepEqual(left.rows, [], 'the departed tab rows do not survive the leave');
    assert.equal(left.actions, null, 'the departed tab actions do not survive the leave');
    assert.equal(left.nextCursor, null, 'the departed tab cursor does not survive the leave');

    listener.release();
    overflow.release();
  });

  it('broadcasts a bounded entries-bearing snapshot to remote tabs for scan-backed caches', async () => {
    const bus = makeChannelFactory();
    const a = store(bus);
    const b = store(bus);

    const cacheA = fakeCache();
    cacheA.set('user:1', { name: 'ada' });
    cacheA.persistence.scan = async () => ({
      rows: [{ key: 'user:1', ttlMs: null, tags: [] }],
      nextCursor: null,
      truncated: { entries: false, bytes: false },
    });
    a.attach(cacheA, { label: 'primary' });
    await delay(10);

    const heard = b.getState().tabs;
    assert.equal(heard.length, 1);
    assert.equal(
      heard[0].snapshot.payload.entries.length,
      1,
      'the broadcast carries bounded entries',
    );
    assert.equal(heard[0].snapshot.payload.entries[0].key, 'user:1');

    a.release();
    b.release();
  });
});
