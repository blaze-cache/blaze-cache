/**
 * `withBlazeFetch`: the Next tag hierarchy on every stored response, composed with —
 * never replaced by — whatever the caller brings, and the `blazeCache` escape hatches
 * left exactly as `@blaze-cache/fetch` defines them.
 *
 * The cache here is a structural stub (the wrapper only needs `get`/`set`/`invalidateTags`),
 * and the network is a stub Response: what is under test is tag *resolution*, which is
 * this package's whole contribution to the fetch wrapper.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { withBlazeFetch } from '@blaze-cache/next/fetch';

import { tick } from './support.mjs'; // happy-dom window: gives the wrapper a `location` to resolve against

const RESOLVED = 'https://blaze-cache.test/api/todos';

function makeFakeCache() {
  const stored = [];
  const invalidated = [];
  return {
    stored,
    invalidated,
    get: () => undefined,
    set(key, value, options) {
      stored.push({ key, value, options });
    },
    invalidateTags(...tags) {
      invalidated.push(tags);
      return [];
    },
  };
}

const network = async () =>
  new Response('{"ok":true}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('tag hierarchy', () => {
  it('stamps framework → next → next:route plus fetch’s default pair', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network });

    await fetch('/api/todos');
    await tick(); // the store is fire-and-forget: settle it before looking inside

    assert.equal(cache.stored.length, 1);
    assert.deepEqual(cache.stored[0].options.tags, [
      'framework',
      'next',
      'next:route',
      'fetch',
      `get ${RESOLVED}`,
    ]);
  });

  it('appends next:route:<route> when the wrapper knows its route', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network, route: 'todos/[id]' });

    await fetch('/api/todos/1');
    await tick();

    assert.deepEqual(cache.stored[0].options.tags, [
      'framework',
      'next',
      'next:route',
      'next:route:todos/[id]',
      'fetch',
      `get ${RESOLVED}/1`,
    ]);
  });

  it('refuses a route that would make the tag hierarchy ambiguous', () => {
    const cache = makeFakeCache();
    assert.throws(
      () => withBlazeFetch(cache, { route: 'a:b' }),
      (error) => error instanceof TypeError && error.message.includes('must not contain ":"'),
      'a `:` in a segment is exactly the collision childTag exists to prevent',
    );
    // App Router's own segment syntax is fine as it stands.
    assert.doesNotThrow(() => withBlazeFetch(cache, { route: 'todos/[id]' }));
  });

  it('composes a wrapper-level tags callback instead of replacing it', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, {
      fetch: network,
      tags: () => ['wrapper-owned'],
    });

    await fetch('/api/todos');
    await tick();

    // The caller's callback replaces fetch's default pair (fetch's own rule) — but the
    // hierarchy still comes first, no matter what the callback returns.
    assert.deepEqual(cache.stored[0].options.tags, [
      'framework',
      'next',
      'next:route',
      'wrapper-owned',
    ]);
  });
});

describe('per-request overrides', () => {
  it('prepends the hierarchy to a caller’s tag array', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network });

    await fetch('/api/todos', { blazeCache: { tags: ['mine'] } });
    await tick();

    // The caller's tags replace fetch's default pair (fetch's resolution rule) — but
    // they can never drop the hierarchy.
    assert.deepEqual(cache.stored[0].options.tags, ['framework', 'next', 'next:route', 'mine']);
  });

  it('prepends the hierarchy to a caller’s tag callback, with its arguments intact', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network });

    await fetch('/api/todos', {
      blazeCache: {
        tags: (response, url, init) => ['fn', init.method, String(url.endsWith('/api/todos'))],
      },
    });
    await tick();

    assert.deepEqual(cache.stored[0].options.tags, [
      'framework',
      'next',
      'next:route',
      'fn',
      'GET',
      'true',
    ]);
  });

  it('passes blazeCache: false straight through — neither read nor written', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network });

    const response = await fetch('/api/todos', { blazeCache: false });

    assert.equal(response.ok, true, 'the network still answered');
    assert.equal(cache.stored.length, 0);
  });

  it('forwards per-request invalidation after the round-trip', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network });

    await fetch('/api/todos', {
      method: 'POST',
      blazeCache: { invalidateTags: ['next:route'] },
    });

    assert.deepEqual(cache.invalidated, [['next:route']]);
    assert.equal(cache.stored.length, 0, 'a POST is not cached by default');
  });

  it('leaves every other per-request override alone', async () => {
    const cache = makeFakeCache();
    const fetch = withBlazeFetch(cache, { fetch: network, ttlMs: 60_000 });

    await fetch('/api/todos', { blazeCache: { ttlMs: 1_000 } });
    await tick();

    assert.equal(cache.stored[0].options.ttlMs, 1_000, 'the caller’s TTL won');
  });
});
