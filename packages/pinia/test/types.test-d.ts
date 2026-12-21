/**
 * Type-level contracts for the plugin — asserted by the compiler under
 * `moduleResolution: Bundler` (this file, against workspace sources) and, via the
 * package's `test` script, under `Node16` against the built `exports` map.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 *
 * Note what is **not** imported: `@blaze-cache/core`. This package does not depend on
 * it, and the `Node16` leg resolves through the package's real dependency graph — a
 * stray core import would fail there, which is the point. The cache type is reached
 * through `purgeKind` instead: any cache the shared helpers accept is a cache this
 * package accepts, without ever naming core's type.
 */
import { expectTypeOf } from 'expect-type';
import { defineStore, type PiniaPlugin } from 'pinia';

import { purgeKind } from '@blaze-cache/integration-core';
import { blazePiniaPlugin, purgeBlazePinia, type BlazeStoreOptions } from '@blaze-cache/pinia';

// --- blazePiniaPlugin -------------------------------------------------------

// The plugin is exactly what `pinia.use()` accepts — no wider, no narrower.
expectTypeOf(blazePiniaPlugin).toEqualTypeOf<PiniaPlugin>();

// --- BlazeStoreOptions ------------------------------------------------------

// Every knob is optional and structural: `blaze: {}` is a complete configuration.
expectTypeOf<BlazeStoreOptions>().toHaveProperty('key').toEqualTypeOf<string | undefined>();
expectTypeOf<BlazeStoreOptions>().toHaveProperty('ttlMs').toEqualTypeOf<number | undefined>();
expectTypeOf<BlazeStoreOptions>()
  .toHaveProperty('tags')
  .toEqualTypeOf<readonly string[] | undefined>();
expectTypeOf<BlazeStoreOptions>()
  .toHaveProperty('pick')
  .toEqualTypeOf<readonly string[] | undefined>();

// --- the `blaze` option, through Pinia's own augmentation -------------------

// The module augmentation makes `blaze` legal on both store forms…
{
  const useOptions = defineStore('type-options', {
    state: () => ({ n: 0 }),
    blaze: { key: 'draft', ttlMs: 5_000, tags: ['session'], pick: ['n'] },
  });
  expectTypeOf(useOptions).toBeFunction();

  const useSetup = defineStore('type-setup', () => ({ n: 0 }), { blaze: {} });
  expectTypeOf(useSetup).toBeFunction();
}

// …and only *well-typed* there: a wrong value type is still an error.
{
  // @ts-expect-error `blaze.key` is a string, not a number
  defineStore('type-bad', { state: () => ({ n: 0 }), blaze: { key: 42 } });
}

// --- purgeBlazePinia --------------------------------------------------------

// The cache parameter is the shared helpers' own — this package never names core's type.
expectTypeOf<Parameters<typeof purgeBlazePinia>[0]>().toEqualTypeOf<
  Parameters<typeof purgeKind>[0]
>();
// The store id is optional, and the result is the same key list `invalidateTags()` returns.
expectTypeOf<Parameters<typeof purgeBlazePinia>[1]>().toEqualTypeOf<string | undefined>();
expectTypeOf<ReturnType<typeof purgeBlazePinia>>().toEqualTypeOf<string[]>();
