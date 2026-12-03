/**
 * Stage 3 item 1: cross-tab aggregation on `blaze-cache:devtools:${namespace}`.
 *
 * A fake channel factory plays BroadcastChannel's role — same name = same bus, no
 * self-delivery, structured clone on the wire — so every assertion is synchronous and
 * deterministic. The real `BroadcastChannel` itself is already covered by core's
 * multi-tab suite.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CrossTabNetwork, createEnvelope, crossTabChannelName } from '../dist/index.js';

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

/** Records every `onTabs`/`onAction` delivery as a plain, future-proof copy. */
function recorder() {
  const calls = { tabs: [], actions: [] };
  return {
    calls,
    handlers: {
      onTabs: (tabs, hidden) => {
        calls.tabs.push({
          ids: tabs.map((tab) => tab.tabId),
          caches: tabs.map((tab) => tab.caches.map((cache) => ({ ...cache }))),
          snapshots: tabs.map((tab) => tab.snapshot),
          hidden,
        });
      },
      onAction: (envelope) => {
        calls.actions.push(envelope);
      },
    },
  };
}

const cacheRef = (id = 'cache-1', clientId = 'client-1', label = 'first') => ({
  cacheId: id,
  clientId,
  label,
});

const snapshotEnvelope = (size = 3) =>
  createEnvelope('client-1', 'cache-1', 'snapshot', {
    stats: { hits: 0, misses: 0, size, capacity: 10, evictions: 0, expirations: 0, hitRate: 0 },
    size,
    capacity: 10,
    totalEntries: size,
    entries: [],
    truncated: { entries: false, bytes: false },
    persistence: null,
  });

describe('cross-tab channel naming', () => {
  it('is namespaced apart from 0.4.0 sync and does not cross namespaces', () => {
    assert.equal(crossTabChannelName('app'), 'blaze-cache:devtools:app');
    assert.notEqual(crossTabChannelName('app'), 'blaze-cache:app\0generation');

    const channel = makeChannelFactory();
    const listener = new CrossTabNetwork(
      { namespace: 'app-a', channel: channel('blaze-cache:devtools:app-a') },
      recorder().handlers,
    );
    const stranger = new CrossTabNetwork(
      { namespace: 'app-b', channel: channel('blaze-cache:devtools:app-b'), tabId: 'tab-b' },
      recorder().handlers,
    );
    stranger.announce([cacheRef('cache-b', 'client-b', 'other')]);
    assert.deepEqual(listener.tabs, [], 'a different namespace never hears this one');
    listener.close();
    stranger.close();
  });
});

describe('hello / bye lifecycle', () => {
  it('announces attached caches, updates them, and leaves on an empty hello', () => {
    const channel = makeChannelFactory();
    const seen = recorder();
    const a = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-a' },
      recorder().handlers,
    );
    const b = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-b' },
      seen.handlers,
    );

    a.announce([cacheRef()]);
    assert.equal(seen.calls.tabs.length, 1);
    assert.deepEqual(seen.calls.tabs[0].ids, ['tab-a']);
    assert.deepEqual(seen.calls.tabs[0].caches[0], [
      { cacheId: 'cache-1', clientId: 'client-1', label: 'first' },
    ]);

    a.announce([cacheRef('cache-2', 'client-2', 'second')]);
    assert.deepEqual(seen.calls.tabs.at(-1).caches[0], [
      { cacheId: 'cache-2', clientId: 'client-2', label: 'second' },
    ]);

    a.announce([]); // Detached everything: the tab has nothing to show.
    assert.deepEqual(seen.calls.tabs.at(-1).ids, []);
    a.close();
    b.close();
  });

  it('says bye on close, ignores its own echoes, and is idempotent', () => {
    const channel = makeChannelFactory();
    const seen = recorder();
    const a = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-a' },
      recorder().handlers,
    );
    new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-b' },
      seen.handlers,
    );
    a.announce([cacheRef()]);
    assert.deepEqual(seen.calls.tabs.at(-1).ids, ['tab-a']);

    a.close();
    assert.equal(a.closed, true);
    assert.deepEqual(seen.calls.tabs.at(-1).ids, [], 'a closed panel leaves the list');
    a.close(); // idempotent
    a.announce([cacheRef()]); // no-op after close
    assert.equal(seen.calls.tabs.at(-1).ids.length, 0);
  });

  it('answers an unknown newcomer so both tabs learn each other', () => {
    const channel = makeChannelFactory();
    const late = recorder();
    const a = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-a' },
      recorder().handlers,
    );
    a.announce([cacheRef()]); // a exists before b is even on the bus
    const b = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-b' },
      late.handlers,
    );
    b.announce([cacheRef('cache-b', 'client-b', 'b')]);
    // b's hello reaches a (unknown), a answers with its own hello, and b learns a.
    assert.deepEqual(
      a.tabs.map((tab) => tab.tabId),
      ['tab-b'],
      'the established tab learns the newcomer',
    );
    assert.deepEqual(
      late.calls.tabs.at(-1).ids,
      ['tab-a'],
      'the newcomer learns the tab that answered it',
    );
    a.close();
    b.close();
  });
});

describe('maxTabs cap', () => {
  it('ignores hellos beyond the cap, never queues them, and counts the overflow', () => {
    const channel = makeChannelFactory();
    const seen = recorder();
    const listener = new CrossTabNetwork(
      {
        namespace: 'app',
        maxTabs: 2,
        channel: channel('blaze-cache:devtools:app'),
        tabId: 'tab-listener',
      },
      seen.handlers,
    );
    const makeTab = (id) =>
      new CrossTabNetwork(
        { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: id },
        recorder().handlers,
      );

    const one = makeTab('tab-1');
    const two = makeTab('tab-2');
    const three = makeTab('tab-3');
    const four = makeTab('tab-4');
    one.announce([cacheRef('c1', 'cl1', 'one')]);
    two.announce([cacheRef('c2', 'cl2', 'two')]);
    three.announce([cacheRef('c3', 'cl3', 'three')]);
    four.announce([cacheRef('c4', 'cl4', 'four')]);

    const last = seen.calls.tabs.at(-1);
    assert.equal(last.ids.length, 2, 'only maxTabs tabs are tracked');
    assert.equal(last.hidden, 2, 'the note counts every ignored hello');

    // State from an ignored tab is never promoted into a tracked slot.
    three.postState(snapshotEnvelope(9), { clientId: 'cl3', cacheId: 'c3' });
    assert.equal(listener.tabs.length, 2);
    assert.equal(
      listener.tabs.some((tab) => tab.tabId === 'tab-3'),
      false,
      'an ignored tab is never queued',
    );

    // A bye from the overflow corrects the note without touching tracked tabs.
    three.close();
    assert.equal(listener.hiddenTabs, 1);
    assert.equal(listener.tabs.length, 2);

    one.close();
    assert.equal(listener.tabs.length, 1);
    assert.equal(listener.hiddenTabs, 1, 'tracked departures do not change the note');

    two.close();
    four.close();
    listener.close();
  });
});

describe('tab-state summaries', () => {
  it('updates only tracked tabs and only carries the snapshot', () => {
    const channel = makeChannelFactory();
    const seen = recorder();
    const chanA = channel('blaze-cache:devtools:app');
    const a = new CrossTabNetwork(
      { namespace: 'app', channel: chanA, tabId: 'tab-a' },
      recorder().handlers,
    );
    new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-b' },
      seen.handlers,
    );
    a.announce([cacheRef()]);

    // Sniff exactly what leaves tab-a, so the payload shape is asserted on the wire.
    const sent = [];
    const originalPost = chanA.postMessage;
    chanA.postMessage = (message) => {
      sent.push(structuredClone(message));
      originalPost.call(chanA, message);
    };

    const snapshot = snapshotEnvelope(5);
    a.postState(snapshot, { clientId: 'client-1', cacheId: 'cache-1' });
    const updated = seen.calls.tabs.at(-1);
    assert.equal(updated.snapshots[0]?.payload.size, 5, 'the summary landed on the tab');
    const stateMessage = sent.find((message) => message.kind === 'tab-state');
    assert.ok(stateMessage, 'postState puts a tab-state on the wire');
    assert.deepEqual(
      Object.keys(stateMessage.payload),
      ['snapshot'],
      'tab-state carries the summary and nothing else',
    );
    assert.equal(stateMessage.clientId, 'client-1', 'attribution rides the envelope');

    // An untracked tab's state is dropped, not queued.
    const stranger = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-x' },
      recorder().handlers,
    );
    stranger.postState(snapshotEnvelope(9), { clientId: 'cx', cacheId: 'cx' });
    assert.equal(seen.calls.tabs.at(-1).snapshots[0]?.payload.size, 5);

    a.close();
    stranger.close();
  });

  it('drops a hostile tab-state snapshot instead of crashing the render path', () => {
    const channel = makeChannelFactory();
    const seen = recorder();
    const a = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-a' },
      recorder().handlers,
    );
    new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-b' },
      seen.handlers,
    );
    const wire = channel('blaze-cache:devtools:app');
    a.announce([cacheRef()]);
    a.postState(snapshotEnvelope(5), { clientId: 'client-1', cacheId: 'cache-1' });
    assert.equal(seen.calls.tabs.at(-1).snapshots[0]?.payload.size, 5);

    // A hostile same-origin peer posts from a tracked tab's id any shape it likes. Every
    // malformed shape must degrade to a dropped message — never a TypeError out of the
    // receive path or into a React render.
    const hostile = (snapshot) =>
      wire.postMessage({
        ...createEnvelope('client-1', 'cache-1', 'tab-state', { snapshot }, 'tab-a'),
      });
    hostile(null);
    hostile({ ...snapshotEnvelope(9), payload: null });
    hostile({ ...snapshotEnvelope(9), payload: { entries: 'boom' } });
    hostile({ ...snapshotEnvelope(9), payload: { entries: [{ key: 42, tags: [], ttlMs: null }] } });
    hostile({
      ...snapshotEnvelope(9),
      payload: { entries: [{ key: 'k', tags: null, ttlMs: null }] },
    });
    hostile({
      ...snapshotEnvelope(9),
      payload: { entries: [{ key: 'k', tags: [], ttlMs: 'soon' }] },
    });

    const last = seen.calls.tabs.at(-1);
    assert.equal(last.snapshots[0]?.payload.size, 5, 'a hostile snapshot is dropped, not merged');
    a.close();
    wire.close();
  });
});

describe('addressed actions and HLC stale-drop', () => {
  const bus = () => {
    const channel = makeChannelFactory();
    const seen = recorder();
    const target = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-target' },
      seen.handlers,
    );
    const sender = new CrossTabNetwork(
      { namespace: 'app', channel: channel('blaze-cache:devtools:app'), tabId: 'tab-sender' },
      recorder().handlers,
    );
    const wire = channel('blaze-cache:devtools:app');
    return { target, sender, wire, seen };
  };

  it('delivers only actions addressed to this tab, plus broadcasts', () => {
    const { target, sender, seen } = bus();

    sender.postAction({
      method: 'clear',
      args: [],
      targetTab: 'tab-somewhere-else',
      clientId: 'client-s',
      cacheId: 'cache-s',
    });
    assert.equal(seen.calls.actions.length, 0, "another tab's address is not ours");

    sender.postAction({
      method: 'clear',
      args: [],
      targetTab: null,
      clientId: 'client-s',
      cacheId: 'cache-s',
    });
    assert.equal(seen.calls.actions.length, 1, 'a broadcast reaches every panel');
    assert.equal(seen.calls.actions[0].targetTab, undefined);

    sender.postAction({
      method: 'touch',
      args: ['user:1'],
      targetTab: 'tab-target',
      clientId: 'client-s',
      cacheId: 'cache-s',
    });
    const addressed = seen.calls.actions.at(-1);
    assert.equal(addressed.targetTab, 'tab-target');
    assert.deepEqual(addressed.payload, { method: 'touch', args: ['user:1'] });
    assert.ok(addressed.stamp, 'every cross-tab action carries an HLC stamp');
    assert.equal(addressed.tabId, 'tab-sender');
    target.close();
    sender.close();
  });

  it('drops addressed actions that are stale, unstamped, or from a future protocol', () => {
    const { target, sender, wire, seen } = bus();

    // A fresh action lands and advances the target's clock past it.
    sender.postAction({
      method: 'clear',
      args: [],
      targetTab: 'tab-target',
      clientId: 'client-s',
      cacheId: 'cache-s',
    });
    assert.equal(seen.calls.actions.length, 1);
    const accepted = seen.calls.actions[0];

    // Replay of the very same stamp: already applied, dropped as stale.
    wire.postMessage({ ...accepted });
    assert.equal(seen.calls.actions.length, 1, 'a replayed stamp is stale');

    // A stamp behind the observed one: dropped.
    wire.postMessage({
      ...createEnvelope(
        'client-s',
        'cache-s',
        'action',
        { method: 'clear', args: [] },
        'tab-sender',
      ),
      targetTab: 'tab-target',
      stamp: { p: 1, l: 0, c: 'tab-sender', s: 1 },
    });
    assert.equal(seen.calls.actions.length, 1, 'a write behind the clock is stale');

    // An addressed action with no stamp cannot prove ordering: rejected.
    wire.postMessage({
      ...createEnvelope(
        'client-s',
        'cache-s',
        'action',
        { method: 'clear', args: [] },
        'tab-sender',
      ),
      targetTab: 'tab-target',
    });
    assert.equal(seen.calls.actions.length, 1, 'an unstamped addressed action is rejected');

    // A newer stamp from the sender still lands.
    sender.postAction({
      method: 'prune',
      args: [],
      targetTab: 'tab-target',
      clientId: 'client-s',
      cacheId: 'cache-s',
    });
    assert.equal(seen.calls.actions.length, 2);

    // Version and kind mismatches degrade to silence, never a throw.
    wire.postMessage({
      ...createEnvelope(
        'client-s',
        'cache-s',
        'action',
        { method: 'clear', args: [] },
        'tab-sender',
      ),
      protocol: 2,
      targetTab: 'tab-target',
    });
    wire.postMessage({
      ...createEnvelope('client-s', 'cache-s', 'mystery', { method: 'clear' }, 'tab-sender'),
      targetTab: 'tab-target',
    });
    wire.postMessage({ not: 'an envelope' });
    assert.equal(seen.calls.actions.length, 2, 'unknown peers degrade to silence');
    target.close();
    sender.close();
  });

  it('drops malformed or far-future stamps without observing or throwing', () => {
    const { target, sender, wire, seen } = bus();

    const reject = (stamp) =>
      wire.postMessage({
        ...createEnvelope(
          'client-s',
          'cache-s',
          'action',
          { method: 'clear', args: [] },
          'tab-sender',
        ),
        targetTab: 'tab-target',
        stamp,
      });

    reject(null);
    reject('not-a-stamp');
    reject({ p: NaN, l: 0, c: 'tab-sender', s: 0 });
    reject({ p: Number.POSITIVE_INFINITY, l: 0, c: 'tab-sender', s: 0 });
    reject({ p: Date.now() + 10 * 60_000, l: 0, c: 'tab-sender', s: 0 }); // past the 5-min skew bound
    assert.equal(seen.calls.actions.length, 0, 'malformed or far-future stamps are dropped');

    // The receiver's clock must be untouched by the rejects: the next sane action lands.
    sender.postAction({
      method: 'prune',
      args: [],
      targetTab: 'tab-target',
      clientId: 'client-s',
      cacheId: 'cache-s',
    });
    assert.equal(
      seen.calls.actions.length,
      1,
      'the next sane action still lands after the rejects',
    );

    target.close();
    sender.close();
  });

  it('rejects a malformed action payload before it reaches the store', () => {
    const { target, wire, seen } = bus();
    wire.postMessage({
      ...createEnvelope(
        'client-s',
        'cache-s',
        'action',
        { method: 42, args: 'nope' },
        'tab-sender',
      ),
      targetTab: 'tab-target',
      stamp: { p: Date.now(), l: 0, c: 'tab-sender', s: 1 },
    });
    assert.equal(seen.calls.actions.length, 0, 'a malformed payload never reaches onAction');
    target.close();
  });
});
