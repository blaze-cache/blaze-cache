/**
 * The Svelte 5 runes path — `@blaze-cache/svelte/runes`: `blazeValue(key)` as a
 * `$state.raw` cell bridged into `svelte/reactivity` by `createSubscriber`.
 *
 * The whole point of this file is the **identity assertion**: rune state is
 * deep-reactive by default, so a refactor from `$state.raw` to plain `$state` would hand
 * templates a *proxy* of the cached object. The probe therefore carries both — the raw
 * handle under test and a plain-`$state` control — and the control is asserted to be
 * proxied: proof the identity check can actually fail, not a tautology.
 *
 * Self-skips below Svelte 5.7 (`createSubscriber` does not exist there, and
 * `svelte/reactivity` is not even resolvable) — the `svelte-4` CI leg runs this file
 * and reports it skipped, not red.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  EMPTY_STATS,
  compileView,
  makeCache,
  mountView,
  obj,
  runesAvailable,
  tick,
} from './support.mjs';
import { multiplexerStats } from '@blaze-cache/integration-core';

const Probe = runesAvailable
  ? await compileView(
      'runes-value',
      `<script>
  import { setBlazeContext } from '@blaze-cache/svelte';
  import { blazeValue } from '@blaze-cache/svelte/runes';

  let { cache, key, box, seed, bump } = $props();

  setBlazeContext(cache);
  const handle = blazeValue(key);

  // The hazard control: plain $state is deep-reactive, so \`control\` is a PROXY of
  // \`seed\` and the comparison below is false. It sits beside the real assertion so a
  // failure of \`box.value === seed\` means the binding regressed — not that the check
  // was vacuous. (A future refactor of blazeValue to plain $state fails the same way.)
  let control = $state(seed);

  $effect(() => {
    box.value = handle.current;
    box.control = control === seed;
    box.renders = (box.renders ?? 0) + 1;
    bump?.();
  });
</script>
<i>probe</i>`,
    )
  : null;

describe('blazeValue (runes path)', { skip: !runesAvailable && 'needs Svelte >= 5.7' }, () => {
  it('$state.raw holds the cache’s live reference — plain $state is the hazard', async () => {
    const cache = await makeCache();
    const seed = obj('a');
    cache.set('runes:id', seed);

    const box = {};
    const mounted = mountView(Probe, { cache, key: 'runes:id', seed, box });
    await tick();

    assert.equal(
      box.value,
      seed,
      'the rendered value must be the cache’s reference itself — no clone, no proxy',
    );
    assert.equal(box.control, false, 'the control proves plain $state WOULD proxy it');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('a write re-renders with the new live reference', async () => {
    const cache = await makeCache();
    const seed = obj('a');
    cache.set('runes:write', seed);

    const box = {};
    const mounted = mountView(Probe, { cache, key: 'runes:write', seed, box });
    await tick();
    assert.equal(box.renders, 1, 'one initial effect run');

    const next = obj('b');
    cache.set('runes:write', next);
    await tick();
    assert.equal(box.value, next, 'the re-render sees the new live reference');
    assert.equal(box.value, cache.peek('runes:write'), '…which is the cache’s own');
    assert.equal(box.renders, 2, 'exactly one re-run for exactly one replacement');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('an unrelated key write does not wake the binding', async () => {
    const cache = await makeCache();
    const seed = obj('x');
    cache.set('runes:stable', seed);

    const box = {};
    const mounted = mountView(Probe, { cache, key: 'runes:stable', seed, box });
    await tick();
    const renders = box.renders;

    cache.set('runes:other', obj('y'));
    await tick();
    assert.equal(box.renders, renders, 'a write to another key must not re-run the effect');

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('unmount returns the cache to its exact pre-mount listener state', async () => {
    const cache = await makeCache();
    const seed = obj('t');
    cache.set('runes:teardown', seed);
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'precondition: a fresh cache has no views',
    );

    const mounted = mountView(Probe, { cache, key: 'runes:teardown', seed, box: {} });
    await tick();
    const during = multiplexerStats(cache);
    assert.equal(during.views, 1, 'the effect’s first read attached one view');
    assert.equal(during.attached, true, 'with the shared wildcard listener on');

    await mounted.unmount();
    await tick();
    assert.deepEqual(
      multiplexerStats(cache),
      EMPTY_STATS,
      'destroying the effect must release the view AND detach the listener',
    );
  });

  it('a synchronous burst coalesces into at most one recompute', async () => {
    const cache = await makeCache();
    const seed = obj('a');
    cache.set('runes:burst', seed);

    const box = {};
    const mounted = mountView(Probe, { cache, key: 'runes:burst', seed, box });
    await tick();
    const before = box.renders;

    for (let i = 0; i < 10; i += 1) cache.set('runes:burst', { n: i + 1 });
    await tick();
    const delta = box.renders - before;
    assert.ok(delta <= 1, `10 rapid mutations recomputed ${delta} times — at most one is allowed`);

    await mounted.unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS);
  });

  it('N mounts share one wildcard listener; the last unmount removes it', async () => {
    const cache = await makeCache();
    const seed = obj('s');
    cache.set('runes:shared', seed);

    const mounts = [0, 1, 2].map(() =>
      mountView(Probe, { cache, key: 'runes:shared', seed, box: {} }),
    );
    await tick();
    const during = multiplexerStats(cache);
    assert.equal(during.views, 3, 'one view per mounted binding');
    assert.equal(during.attached, true, '…but a single shared wildcard listener for all three');

    await mounts[0].unmount();
    await mounts[1].unmount();
    await tick();
    assert.equal(
      multiplexerStats(cache).attached,
      true,
      'one binding still watches — the listener must stay',
    );

    await mounts[2].unmount();
    await tick();
    assert.deepEqual(multiplexerStats(cache), EMPTY_STATS, 'the last unmount detaches it');
  });
});
