/**
 * The imperative verbs: stable write/invalidate/flush callbacks over the provider's
 * cache, options read at call time, and failures routed to `onError` instead of React's
 * error path.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { act, createElement as h } from 'react';

import {
  BlazeProvider,
  useBlazeFlush,
  useBlazeInvalidate,
  useBlazeSet,
  useBlazeValue,
} from '@blaze-cache/react';

import { makeCache, render } from './support.mjs';

describe('useBlazeSet', () => {
  it('writes through the provider cache and re-renders its readers', async () => {
    const cache = await makeCache();
    let save;
    let shown;
    const Writer = () => {
      save = useBlazeSet('imp:write');
      const value = useBlazeValue('imp:write');
      shown = value;
      return h('i', null, value?.label ?? 'empty');
    };

    const view = await render(h(BlazeProvider, { cache }, h(Writer)));
    assert.equal(view.text(), 'empty');

    await act(async () => {
      save({ label: 'saved' });
    });
    assert.equal(view.text(), 'saved');
    assert.equal(cache.peek('imp:write'), shown, 'the reader holds the cache’s own object');
    await view.unmount();
  });

  it('keeps one callback identity while reading fresh options at call time', async () => {
    const cache = await makeCache();
    let save;
    let options = { tags: ['react:draft'] };
    const Writer = () => {
      save = useBlazeSet('imp:opts', options);
      return h('i', null, 'ok');
    };
    const tree = () => h(BlazeProvider, { cache }, h(Writer));

    const view = await render(tree());
    const first = save;

    options = { tags: ['react:profile'] }; // a new bag on the next render
    await view.rerender(tree());
    assert.equal(save, first, 'a new options object must not re-create the callback');

    await act(async () => {
      first({ label: 'x' });
    });
    assert.deepEqual(cache.tagsOf('imp:opts'), ['react:profile'], 'the latest bag won');
    await view.unmount();
  });

  it('reports a throwing write to onError with source imperative', async () => {
    const cache = await makeCache();
    const seen = [];
    let save;
    const Writer = () => {
      save = useBlazeSet('imp:fails');
      return h('i', null, 'ok');
    };

    const view = await render(
      h(
        BlazeProvider,
        { cache, onError: (error, source) => seen.push([error.message, source]) },
        h(Writer),
      ),
    );

    const original = cache.set;
    cache.set = () => {
      throw new Error('quota reached');
    };
    try {
      save({ label: 'nope' }); // must not throw into the event handler
    } finally {
      cache.set = original;
    }

    assert.deepEqual(seen, [['quota reached', 'imperative']]);
    assert.equal(cache.has('imp:fails'), false);
    await view.unmount();
  });
});

describe('useBlazeInvalidate', () => {
  it('drops a key, a kind, a tag set and finally everything', async () => {
    const cache = await makeCache();
    cache.set('imp:a', { n: 1 }, { tags: ['react:draft'] });
    cache.set('imp:b', { n: 2 }, { tags: ['react:draft:form'] }); // nested under the kind
    cache.set('imp:c', { n: 3 }, { tags: ['react:profile'] });
    cache.set('imp:d', { n: 4 });

    let invalidate;
    const Probe = () => {
      invalidate = useBlazeInvalidate();
      return h('i', null, 'ok');
    };
    const view = await render(h(BlazeProvider, { cache }, h(Probe)));

    assert.equal(invalidate.key('imp:a'), true, 'it was there');
    assert.equal(invalidate.key('imp:a'), false, 'it is not any more');
    assert.equal(cache.has('imp:a'), false);

    assert.deepEqual(invalidate.kind('react:draft'), ['imp:b'], 'the nested feature tag fell too');
    assert.equal(cache.has('imp:b'), false);
    assert.equal(cache.has('imp:c'), true, 'a sibling binding is untouched');

    assert.deepEqual(invalidate.tags('react:profile'), ['imp:c']);
    assert.equal(cache.has('imp:c'), false);
    assert.equal(cache.has('imp:d'), true);

    invalidate.all();
    assert.deepEqual(cache.keys(), []);
    await view.unmount();
  });

  it('reports a failing invalidation and returns the fallback', async () => {
    const cache = await makeCache();
    cache.set('imp:keeper', { n: 1 }, { tags: ['react:safe'] });
    const seen = [];
    let invalidate;
    const Probe = () => {
      invalidate = useBlazeInvalidate();
      return h('i', null, 'ok');
    };

    const view = await render(
      h(
        BlazeProvider,
        { cache, onError: (error, source) => seen.push([error.message, source]) },
        h(Probe),
      ),
    );

    const original = cache.invalidateTags;
    cache.invalidateTags = () => {
      throw new Error('storage locked');
    };
    try {
      assert.deepEqual(invalidate.tags('react:safe'), [], 'the fallback, not a throw');
      assert.deepEqual(invalidate.kind('react:safe'), []);
    } finally {
      cache.invalidateTags = original;
    }

    const originalClear = cache.clear;
    cache.clear = () => {
      throw new Error('storage locked');
    };
    try {
      assert.equal(invalidate.all(), undefined);
    } finally {
      cache.clear = originalClear;
    }

    assert.deepEqual(seen, [
      ['storage locked', 'imperative'],
      ['storage locked', 'imperative'],
      ['storage locked', 'imperative'],
    ]);
    assert.equal(cache.has('imp:keeper'), true, 'nothing was dropped behind the failure');
    await view.unmount();
  });
});

describe('useBlazeFlush', () => {
  it('hands back the cache’s own flush promise, unaltered', async () => {
    const cache = await makeCache();
    const sentinel = Promise.resolve('flushed');
    let flush;
    const Probe = () => {
      flush = useBlazeFlush();
      return h('i', null, 'ok');
    };

    const view = await render(h(BlazeProvider, { cache }, h(Probe)));
    const first = flush;
    await view.rerender(h(BlazeProvider, { cache }, h(Probe)));
    assert.equal(flush, first, 'stable across renders');

    const original = cache.flush;
    cache.flush = () => sentinel;
    try {
      // Returned as-is: a caller-owned promise rejects to the caller, not to onError.
      assert.equal(flush(), sentinel);
    } finally {
      cache.flush = original;
    }

    await assert.doesNotReject(() => first());
    await view.unmount();
  });
});
