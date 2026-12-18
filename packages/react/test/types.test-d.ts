/**
 * Type-level contracts for the provider and the value hooks — asserted by the compiler
 * under `moduleResolution: Bundler` (this file, against workspace sources) and, via the
 * package's `test` script, under `Node16` against the built `exports` map.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 */
import { expectTypeOf } from 'expect-type';

import type { BlazeCache, BlazeCacheOptions, QueryResult } from '@blaze-cache/core';
import type { BlazeAsyncState as CoreAsyncState } from '@blaze-cache/integration-core';
import {
  BlazeProvider,
  type BlazeAsyncState,
  type BlazeContextValue,
  type BlazeErrorHandler,
  type BlazeErrorSource,
  type BlazeInvalidators,
  type BlazeProviderProps,
  type BlazeQueryState,
  useBlazeAsyncValue,
  useBlazeCache,
  useBlazeFlush,
  useBlazeInvalidate,
  useBlazePeek,
  useBlazeQueryState,
  useBlazeSet,
  useBlazeValue,
  type UseBlazeAsyncValueOptions,
  type UseBlazeQueryStateOptions,
  type UseBlazeValueOptions,
} from '@blaze-cache/react';

// --- useBlazeValue ---------------------------------------------------------

// Defaults to any, honours an explicit element type.
expectTypeOf(useBlazeValue('k')).toEqualTypeOf<any>();
expectTypeOf(useBlazeValue<string>('k')).toEqualTypeOf<string | undefined>();
expectTypeOf(useBlazeValue<{ id: number }>('k')).toEqualTypeOf<{ id: number } | undefined>();

// The option bag is optional and structural.
expectTypeOf(useBlazeValue<string>('k', { throttleMs: 16 })).toEqualTypeOf<string | undefined>();
expectTypeOf(useBlazeValue<string>('k', { onError: (error: unknown) => void 0 })).toEqualTypeOf<
  string | undefined
>();

// --- useBlazePeek ----------------------------------------------------------

// Same value shape, no subscription.
expectTypeOf(useBlazePeek<number>('k')).toEqualTypeOf<number | undefined>();

// --- useBlazeCache ---------------------------------------------------------

// Exposes the cache instance and the error dispatcher.
{
  const value = useBlazeCache<string>();
  expectTypeOf(value.cache).toEqualTypeOf<BlazeCache<string>>();
  expectTypeOf(value.onError).toEqualTypeOf<
    (error: unknown, source: 'createCache' | 'listener' | 'view' | 'hook' | 'imperative') => void
  >();
}

// --- BlazeProvider ---------------------------------------------------------

// A ready-made cache, a factory and plain creation options all fit the props.
expectTypeOf<{ cache: BlazeCache<string> }>().toMatchTypeOf<
  Parameters<typeof BlazeProvider<string>>[0]
>();
expectTypeOf<{ createCache: () => Promise<BlazeCache<string>> }>().toMatchTypeOf<
  Parameters<typeof BlazeProvider<string>>[0]
>();
expectTypeOf<{ createCache: { wasm: Uint8Array; persistence: false } }>().toMatchTypeOf<
  Parameters<typeof BlazeProvider<string>>[0]
>();

// --- useBlazeQueryState ----------------------------------------------------

// The page's status, its rows by reference, and the two controls.
{
  const page = useBlazeQueryState<{ id: number }>({ prefix: 'todos:', limit: 20 });
  expectTypeOf(page.status).toEqualTypeOf<'pending' | 'ready' | 'error'>();
  expectTypeOf(page.items).toEqualTypeOf<QueryResult<{ id: number }>['items']>();
  expectTypeOf(page.nextCursor).toEqualTypeOf<string | null>();
  expectTypeOf(page.total).toEqualTypeOf<number | undefined>();
  expectTypeOf(page.truncated).toEqualTypeOf<boolean | undefined>();
  expectTypeOf(page.error).toEqualTypeOf<unknown>();
  expectTypeOf(page.loadMore).toEqualTypeOf<() => void>();
  expectTypeOf(page.refresh).toEqualTypeOf<() => void>();
}

// The generic defaults to any; the option bag stays structural.
expectTypeOf(useBlazeQueryState({ prefix: 'k', limit: 1 }).items).toEqualTypeOf<
  QueryResult<any>['items']
>();
expectTypeOf(
  useBlazeQueryState<string>({ prefix: 'k', limit: 1 }, { tiered: true, throttleMs: 8 }),
).toEqualTypeOf<BlazeQueryState<string>>();
expectTypeOf(
  useBlazeQueryState<string>({ prefix: 'k', limit: 1 }, { onError: (error: unknown) => void 0 }),
).toEqualTypeOf<BlazeQueryState<string>>();

// --- useBlazeAsyncValue ----------------------------------------------------

// The shared pending/ready/error machine, with the value by reference.
{
  const state = useBlazeAsyncValue<{ id: number }>('k');
  expectTypeOf(state.status).toEqualTypeOf<'pending' | 'ready' | 'error'>();
  expectTypeOf(state.value).toEqualTypeOf<{ id: number } | undefined>();
  expectTypeOf(state.error).toEqualTypeOf<unknown>();
  expectTypeOf(state.stale).toEqualTypeOf<boolean | undefined>();
}

// The generic defaults to any; the loader signature and the suspense flag are checked.
expectTypeOf(useBlazeAsyncValue('k')).toEqualTypeOf<BlazeAsyncState<any>>();
expectTypeOf(
  useBlazeAsyncValue<string>('k', {
    suspense: true,
    load: (key: string) => Promise.resolve(key.length % 2 === 0 ? 'even' : undefined),
    onError: (error: unknown) => void 0,
  }),
).toEqualTypeOf<BlazeAsyncState<string>>();

// The state type is re-exported from this package's barrel, and it is the *same* type
// `integration-core` defines — a drift between the two would break every consumer that
// names it from either side.
expectTypeOf<BlazeAsyncState<string>>().toEqualTypeOf<CoreAsyncState<string>>();

// --- imperative helpers ----------------------------------------------------

// The three verbs, with their exact return types.
expectTypeOf(useBlazeSet<string>('k', { tags: ['t'], ttlMs: 1_000 })).toEqualTypeOf<
  (value: string) => void
>();
{
  const invalidate = useBlazeInvalidate();
  expectTypeOf(invalidate.key).toEqualTypeOf<(key: string) => boolean>();
  expectTypeOf(invalidate.tags).toEqualTypeOf<(...tags: string[]) => string[]>();
  expectTypeOf(invalidate.kind).toEqualTypeOf<(kind: string) => string[]>();
  expectTypeOf(invalidate.all).toEqualTypeOf<() => void>();
}
expectTypeOf(useBlazeFlush()).toEqualTypeOf<() => Promise<void>>();

// --- the exported type surface ---------------------------------------------

// Every failure the bindings report funnels into one source union and one handler.
expectTypeOf<BlazeErrorSource>().toEqualTypeOf<
  'createCache' | 'listener' | 'view' | 'hook' | 'imperative'
>();
expectTypeOf<BlazeErrorHandler>().toEqualTypeOf<
  (error: unknown, source: BlazeErrorSource) => void
>();
expectTypeOf<BlazeContextValue<string>>()
  .toHaveProperty('cache')
  .toEqualTypeOf<BlazeCache<string>>();
expectTypeOf<BlazeContextValue<string>>()
  .toHaveProperty('onError')
  .toEqualTypeOf<BlazeErrorHandler>();

// The option bags are exported, structural and optional throughout.
expectTypeOf<UseBlazeValueOptions>()
  .toHaveProperty('throttleMs')
  .toEqualTypeOf<number | undefined>();
expectTypeOf<UseBlazeValueOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();
expectTypeOf<UseBlazeQueryStateOptions>()
  .toHaveProperty('tiered')
  .toEqualTypeOf<boolean | undefined>();
expectTypeOf<UseBlazeQueryStateOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();
expectTypeOf<UseBlazeAsyncValueOptions<string>>()
  .toHaveProperty('suspense')
  .toEqualTypeOf<boolean | undefined>();
expectTypeOf<UseBlazeAsyncValueOptions<string>>()
  .toHaveProperty('load')
  .toEqualTypeOf<((key: string) => string | undefined | Promise<string | undefined>) | undefined>();
expectTypeOf<BlazeInvalidators>()
  .toHaveProperty('kind')
  .toEqualTypeOf<(kind: string) => string[]>();

// Provider props carry the generic through to the cache they accept.
expectTypeOf<BlazeProviderProps<string>>()
  .toHaveProperty('cache')
  .toEqualTypeOf<BlazeCache<string> | undefined>();
expectTypeOf<BlazeProviderProps<string>>()
  .toHaveProperty('createCache')
  .toEqualTypeOf<BlazeCacheOptions | (() => Promise<BlazeCache<string>>) | undefined>();
