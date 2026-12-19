/**
 * Type-level contracts for `@blaze-cache/next` — asserted by the compiler under
 * `moduleResolution: Bundler` (this file, against workspace sources) and, via the
 * package's `test` script, under `Node16` against the built `exports` map — both the
 * root entry and the `./fetch` subpath.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 */
import { expectTypeOf } from 'expect-type';
import type { ReactNode } from 'react';

import type { BlazeCache, BlazeCacheOptions, QueryResult } from '@blaze-cache/core';
import type { BlazeFetch, BlazeFetchCacheLike, BlazeFetchOptions } from '@blaze-cache/fetch';
import {
  BlazeCacheProvider,
  type BlazeAsyncState,
  type BlazeCacheProviderProps,
  type BlazeContextValue,
  type BlazeErrorHandler,
  type BlazeErrorSource,
  type BlazeInvalidators,
  type BlazeQueryState,
  type UseBlazeAsyncValueOptions,
  type UseBlazeQueryStateOptions,
  type UseBlazeValueOptions,
  useBlazeAsyncValue,
  useBlazeCache,
  useBlazeFlush,
  useBlazeHydrated,
  useBlazeInvalidate,
  useBlazePeek,
  useBlazeQueryState,
  useBlazeSet,
  useBlazeValue,
} from '@blaze-cache/next';
// Exactly one provider concept ships from this package: `BlazeCacheProvider`. React's
// ready-cache `BlazeProvider` is deliberately *not* re-exported — an app that already
// owns a cache passes it as the `cache` prop instead of reaching for a second provider.
// @ts-expect-error — BlazeProvider is not part of this package's exports.
import { BlazeProvider } from '@blaze-cache/next';
import { withBlazeFetch, type WithBlazeFetchOptions } from '@blaze-cache/next/fetch';
import {
  useBlazeAsyncValue as reactUseBlazeAsyncValue,
  useBlazeCache as reactUseBlazeCache,
  useBlazeFlush as reactUseBlazeFlush,
  useBlazeInvalidate as reactUseBlazeInvalidate,
  useBlazePeek as reactUseBlazePeek,
  useBlazeQueryState as reactUseBlazeQueryState,
  useBlazeSet as reactUseBlazeSet,
  useBlazeValue as reactUseBlazeValue,
  type BlazeAsyncState as ReactBlazeAsyncState,
  type BlazeContextValue as ReactBlazeContextValue,
  type BlazeErrorHandler as ReactBlazeErrorHandler,
  type BlazeErrorSource as ReactBlazeErrorSource,
  type BlazeInvalidators as ReactBlazeInvalidators,
  type BlazeQueryState as ReactBlazeQueryState,
  type UseBlazeAsyncValueOptions as ReactUseBlazeAsyncValueOptions,
  type UseBlazeQueryStateOptions as ReactUseBlazeQueryStateOptions,
  type UseBlazeValueOptions as ReactUseBlazeValueOptions,
} from '@blaze-cache/react';

// --- useBlazeHydrated ------------------------------------------------------

// The gate is a plain boolean, and a boolean is all it ever reports — "no provider" is a
// throw, not a third state.
expectTypeOf(useBlazeHydrated()).toEqualTypeOf<boolean>();
expectTypeOf(useBlazeHydrated).toEqualTypeOf<() => boolean>();

// --- BlazeCacheProvider ----------------------------------------------------

// The snapshot bridge is untyped on purpose: `makeSnapshotFromRecords`'s output (or its
// parsed JSON) arrives from a server component, so anything fits and nothing is trusted.
expectTypeOf<BlazeCacheProviderProps<string>>()
  .toHaveProperty('initialSnapshot')
  .toEqualTypeOf<unknown>();

// Creation options, a factory and a ready-made cache all fit — with the generic carried
// through to the cache the subtree will read.
expectTypeOf<BlazeCacheProviderProps<string>>()
  .toHaveProperty('cache')
  .toEqualTypeOf<BlazeCache<string> | undefined>();
expectTypeOf<BlazeCacheProviderProps<string>>()
  .toHaveProperty('createCache')
  .toEqualTypeOf<BlazeCacheOptions | (() => Promise<BlazeCache<string>>) | undefined>();
expectTypeOf<{ cache: BlazeCache<string> }>().toMatchTypeOf<
  Parameters<typeof BlazeCacheProvider<string>>[0]
>();
expectTypeOf<{ createCache: () => Promise<BlazeCache<string>> }>().toMatchTypeOf<
  Parameters<typeof BlazeCacheProvider<string>>[0]
>();
expectTypeOf<{ createCache: { wasm: Uint8Array; persistence: false } }>().toMatchTypeOf<
  Parameters<typeof BlazeCacheProvider<string>>[0]
>();
expectTypeOf<{ initialSnapshot: { version: number; records: unknown[] } }>().toMatchTypeOf<
  Parameters<typeof BlazeCacheProvider>[0]
>();

// The error sink is the shared one, and children stay optional React nodes.
expectTypeOf<BlazeCacheProviderProps<string>>()
  .toHaveProperty('onError')
  .toEqualTypeOf<BlazeErrorHandler | undefined>();
expectTypeOf<BlazeCacheProviderProps<string>>()
  .toHaveProperty('children')
  .toEqualTypeOf<ReactNode | undefined>();

// --- re-exported hooks: identity with @blaze-cache/react -------------------

// Every hook the barrel re-exports must be *the* react binding's function — a second
// copy with a widened or narrowed signature would break the shared context silently.
expectTypeOf(useBlazeValue).toEqualTypeOf<typeof reactUseBlazeValue>();
expectTypeOf(useBlazePeek).toEqualTypeOf<typeof reactUseBlazePeek>();
expectTypeOf(useBlazeCache).toEqualTypeOf<typeof reactUseBlazeCache>();
expectTypeOf(useBlazeQueryState).toEqualTypeOf<typeof reactUseBlazeQueryState>();
expectTypeOf(useBlazeAsyncValue).toEqualTypeOf<typeof reactUseBlazeAsyncValue>();
expectTypeOf(useBlazeSet).toEqualTypeOf<typeof reactUseBlazeSet>();
expectTypeOf(useBlazeInvalidate).toEqualTypeOf<typeof reactUseBlazeInvalidate>();
expectTypeOf(useBlazeFlush).toEqualTypeOf<typeof reactUseBlazeFlush>();

// …and the generics still do their job when called through this package.
expectTypeOf(useBlazeValue<string>('k')).toEqualTypeOf<string | undefined>();
expectTypeOf(useBlazePeek<number>('k')).toEqualTypeOf<number | undefined>();
expectTypeOf(useBlazeSet<string>('k', { tags: ['t'] })).toEqualTypeOf<(value: string) => void>();
expectTypeOf(useBlazeQueryState({ prefix: 'k', limit: 1 }).items).toEqualTypeOf<
  QueryResult<any>['items']
>();

// --- re-exported types: identity with @blaze-cache/react -------------------

expectTypeOf<BlazeAsyncState<string>>().toEqualTypeOf<ReactBlazeAsyncState<string>>();
expectTypeOf<BlazeContextValue<string>>().toEqualTypeOf<ReactBlazeContextValue<string>>();
expectTypeOf<BlazeErrorHandler>().toEqualTypeOf<ReactBlazeErrorHandler>();
expectTypeOf<BlazeErrorSource>().toEqualTypeOf<ReactBlazeErrorSource>();
expectTypeOf<BlazeInvalidators>().toEqualTypeOf<ReactBlazeInvalidators>();
expectTypeOf<BlazeQueryState<string>>().toEqualTypeOf<ReactBlazeQueryState<string>>();
expectTypeOf<UseBlazeValueOptions>().toEqualTypeOf<ReactUseBlazeValueOptions>();
expectTypeOf<UseBlazeQueryStateOptions>().toEqualTypeOf<ReactUseBlazeQueryStateOptions>();
expectTypeOf<UseBlazeAsyncValueOptions<string>>().toEqualTypeOf<
  ReactUseBlazeAsyncValueOptions<string>
>();

// --- withBlazeFetch --------------------------------------------------------

// A drop-in `fetch`: the wrapper's return is `BlazeFetch`, which is assignable to the
// global — `withBlazeFetch(cache)` can be handed to anything expecting `typeof fetch`.
expectTypeOf<ReturnType<typeof withBlazeFetch>>().toEqualTypeOf<BlazeFetch>();
expectTypeOf<BlazeFetch>().toMatchTypeOf<typeof fetch>();

// Any real cache satisfies the structural parameter…
expectTypeOf<BlazeCache>().toMatchTypeOf<BlazeFetchCacheLike>();
expectTypeOf<Parameters<typeof withBlazeFetch>[0]>().toEqualTypeOf<BlazeFetchCacheLike>();

// …and the options are the fetch wrapper's, plus the route stamp.
expectTypeOf<Parameters<typeof withBlazeFetch>[1]>().toEqualTypeOf<
  WithBlazeFetchOptions | undefined
>();
expectTypeOf<WithBlazeFetchOptions>().toMatchTypeOf<BlazeFetchOptions>();
expectTypeOf<WithBlazeFetchOptions['route']>().toEqualTypeOf<string | undefined>();
expectTypeOf<NonNullable<WithBlazeFetchOptions['tags']>>().toEqualTypeOf<
  NonNullable<BlazeFetchOptions['tags']>
>();
