/**
 * `createBlazeKitCache` — the gate, and what the browser side hands back.
 *
 * The *position* of the gate is asserted statically in `package.test.mjs` (the
 * `browser` check sits before the package's one dynamic `import('@blaze-cache/core')`);
 * here it is observed at runtime, and the browser branch is driven against the **real**
 * wasm binary — a facade that only pretended to be core's cache would pass every other
 * test in this suite.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { multiplexerStats } from '@blaze-cache/integration-core';
import { createBlazeKitCache } from '@blaze-cache/sveltekit';

import { EMPTY_STATS, wasmBytes } from './support.mjs';

describe('the browser gate', () => {
  it('resolves undefined on the server — no cache, no wasm, no core', async () => {
    // `module` is deliberately not a `WebAssembly.Module`: nothing may ever construct a
    // cache from it, so a leak past the gate would surface as a rejection right here.
    const cache = await createBlazeKitCache({ browser: false, module: 'not-a-module' });
    assert.equal(cache, undefined);
  });
});

describe('the browser branch', () => {
  it('builds the real wasm cache with core options passed through', async () => {
    const module = await WebAssembly.compile(wasmBytes);
    const cache = await createBlazeKitCache({
      browser: true,
      module,
      persistence: false,
      capacity: 5,
    });

    assert.ok(cache, 'the browser branch hands back the real thing');
    assert.equal(cache.capacity(), 5, "core's options travel untouched");
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'creation attaches nothing');

    const todos = [{ id: 1, text: 'one' }];
    cache.set('kit:todos', todos);
    assert.equal(cache.peek('kit:todos'), todos, 'by reference');
    assert.deepEqual([...cache.keys()], ['kit:todos']);
    assert.equal(cache.has('kit:other'), false);
  });

  it('creates an independent cache per call — the once-only rule lives at the call site', async () => {
    const module = await WebAssembly.compile(wasmBytes);
    const first = await createBlazeKitCache({ browser: true, module, persistence: false });
    const second = await createBlazeKitCache({ browser: true, module, persistence: false });

    assert.notEqual(first, second, 'no hidden module singleton');
    first.set('only:first', 1);
    assert.equal(second.has('only:first'), false, 'the two caches share nothing');
  });
});
