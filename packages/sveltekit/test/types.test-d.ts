/**
 * Type-level contracts for the browser gate, the context hand-off and the per-request
 * facade — asserted by the compiler under `moduleResolution: Bundler` (this file, against
 * workspace sources) and, via the package's `test` script, under `Node16` against the
 * built `exports` map.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 */
import { expectTypeOf } from 'expect-type';

import type {
  BlazeCache,
  BlazeCacheOptions,
  CacheEvent,
  QueryResult,
  SetOptions,
} from '@blaze-cache/core';
import {
  BlazeKitServerCache,
  createBlazeKitCache,
  setBlazeKitContext,
  type BlazeKitCacheOptions,
  type BlazeKitContext,
  type BlazeKitContextOptions,
} from '@blaze-cache/sveltekit';

declare const cache: BlazeCache<string>;

// --- createBlazeKitCache -------------------------------------------------------

// `browser` is required and explicit; everything else is core's option bag, unchanged.
expectTypeOf<BlazeKitCacheOptions>().toMatchTypeOf<BlazeCacheOptions>();
expectTypeOf<BlazeKitCacheOptions['browser']>().toEqualTypeOf<boolean>();

// The gate shows in the type: a cache or nothing — the server branch resolves
// `undefined` rather than a stub, so callers must narrow before they read.
expectTypeOf(createBlazeKitCache({ browser: false })).toEqualTypeOf<
  Promise<BlazeCache<any> | undefined>
>();
expectTypeOf(createBlazeKitCache<string>({ browser: true })).toEqualTypeOf<
  Promise<BlazeCache<string> | undefined>
>();

// --- setBlazeKitContext --------------------------------------------------------

// The handle the root layout keeps: the cache it serves plus the navigation hook.
expectTypeOf(setBlazeKitContext({ browser: true, cache })).toEqualTypeOf<BlazeKitContext<string>>();
expectTypeOf(setBlazeKitContext<string>({ browser: true, cache })).toEqualTypeOf<
  BlazeKitContext<string>
>();
// On the server the cache argument is ignored — no cache needed to build a facade.
expectTypeOf(setBlazeKitContext({ browser: false, snapshot: {} })).toEqualTypeOf<
  BlazeKitContext<any>
>();

// The handle's members: the real cache in the browser, and an `unknown`-shaped restore
// (snapshots cross the SvelteKit data boundary as parsed JSON — never a typed value).
declare const blaze: BlazeKitContext<{ id: number }>;
expectTypeOf(blaze.cache).toEqualTypeOf<BlazeCache<{ id: number }>>();
expectTypeOf(blaze.restore).toEqualTypeOf<(snapshot: unknown) => void>();

// The option bag itself, for consumers annotating their own helpers.
expectTypeOf<BlazeKitContextOptions<string>['browser']>().toEqualTypeOf<boolean>();
expectTypeOf<BlazeKitContextOptions<string>['cache']>().toEqualTypeOf<
  BlazeCache<string> | undefined
>();
expectTypeOf<BlazeKitContextOptions<string>['snapshot']>().toEqualTypeOf<unknown>();

// --- BlazeKitServerCache -------------------------------------------------------

// The facade mirrors the surface the bindings call, generic in the value — its query
// answers with core's `QueryResult`, so a server page types like the client's.
declare const server: BlazeKitServerCache<{ id: number }>;
expectTypeOf(server.has('k')).toEqualTypeOf<boolean>();
expectTypeOf(server.peek('k')).toEqualTypeOf<{ id: number } | undefined>();
expectTypeOf(server.keys()).toEqualTypeOf<IterableIterator<string>>();
expectTypeOf(server.keysWithTag('t')).toEqualTypeOf<string[]>();
expectTypeOf(server.tagsOf('k')).toEqualTypeOf<string[]>();
expectTypeOf(server.query({ limit: 1 })).toEqualTypeOf<QueryResult<{ id: number }>>();
expectTypeOf(server.queryAsync({ limit: 1 })).toEqualTypeOf<Promise<QueryResult<{ id: number }>>>();
expectTypeOf(server.adopt).toEqualTypeOf<(snapshot: unknown) => void>();
expectTypeOf(server.set).toEqualTypeOf<
  (key: string, value: { id: number }, options?: SetOptions) => void
>();
expectTypeOf(server.delete).toEqualTypeOf<(key: string) => void>();
expectTypeOf(server.clear).toEqualTypeOf<() => void>();
expectTypeOf(server.invalidateTags).toEqualTypeOf<(tags: readonly string[]) => void>();
expectTypeOf(server.on).toEqualTypeOf<
  (listener: (event: CacheEvent<{ id: number }>) => void) => () => void
>();

// The generic follows the constructor…
expectTypeOf(new BlazeKitServerCache<string>().peek('k')).toEqualTypeOf<string | undefined>();

// …and `BlazeCache` stays nominal: the facade is *cast* into it at the hand-off (the
// same pattern as `@blaze-cache/next`'s snapshot window), never structurally assigned.
// @ts-expect-error — nominal class: structural assignability must not hold.
expectTypeOf<BlazeKitServerCache>().toMatchTypeOf<BlazeCache>();
