/**
 * Type-level contracts for the provider and the accessors — asserted by the compiler
 * under `moduleResolution: Bundler` (this file, against workspace sources) and, via the
 * package's `test` script, under `Node16` against the built `exports` map.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 */
import { expectTypeOf } from 'expect-type';
import type { Accessor, JSX } from 'solid-js';

import type { BlazeCache, QueryOptions, QueryResult } from '@blaze-cache/core';
import type { BlazeAsyncState } from '@blaze-cache/integration-core';
import {
  BlazeProvider,
  createBlazeAsyncValue,
  createBlazeQuery,
  createBlazeValue,
  useBlaze,
  type BlazeContextValue,
  type BlazeErrorHandler,
  type BlazeErrorSource,
  type BlazeProviderProps,
  type BlazeQueryState,
  type CreateBlazeAsyncValueOptions,
  type CreateBlazeQueryOptions,
  type CreateBlazeValueOptions,
} from '@blaze-cache/solid';

// --- useBlaze ----------------------------------------------------------------

// The context, generically typed and never nullable (a missing provider throws).
expectTypeOf(useBlaze()).toEqualTypeOf<BlazeContextValue<any>>();
expectTypeOf(useBlaze<string>()).toEqualTypeOf<BlazeContextValue<string>>();

{
  const context = useBlaze<{ id: number }>();
  expectTypeOf(context).toEqualTypeOf<BlazeContextValue<{ id: number }>>();
  expectTypeOf(context.cache).toEqualTypeOf<BlazeCache<{ id: number }>>();
  expectTypeOf(context.onError).toEqualTypeOf<BlazeErrorHandler>();
}

// --- BlazeProvider -----------------------------------------------------------

// Props: the ready-made cache is required, the handler and children are optional.
expectTypeOf<BlazeProviderProps<string>>()
  .toHaveProperty('cache')
  .toEqualTypeOf<BlazeCache<string>>();
expectTypeOf<BlazeProviderProps<string>>()
  .toHaveProperty('onError')
  .toEqualTypeOf<BlazeErrorHandler | undefined>();
expectTypeOf<BlazeProviderProps<string>>()
  .toHaveProperty('children')
  .toEqualTypeOf<JSX.Element | undefined>();
expectTypeOf<Parameters<typeof BlazeProvider<string>>[0]>().toEqualTypeOf<
  BlazeProviderProps<string>
>();

// --- createBlazeValue --------------------------------------------------------

// The live reference as an accessor — `undefined` until a record exists; the generic
// carries through to the value.
expectTypeOf(createBlazeValue('k')).toEqualTypeOf<Accessor<any>>();
expectTypeOf(createBlazeValue<string>('k')).toEqualTypeOf<Accessor<string | undefined>>();
expectTypeOf(createBlazeValue<{ id: number }>('k')).toEqualTypeOf<
  Accessor<{ id: number } | undefined>
>();
expectTypeOf(createBlazeValue<string>('k', { throttleMs: 16 })).toEqualTypeOf<
  Accessor<string | undefined>
>();

// --- createBlazeQuery --------------------------------------------------------

// A live page as an accessor; status is pending-or-ready-or-error (a setup failure
// throws instead of landing in the state).
expectTypeOf(createBlazeQuery({ prefix: 'k', limit: 1 })).toEqualTypeOf<
  Accessor<BlazeQueryState<any>>
>();
expectTypeOf(createBlazeQuery<string>({ prefix: 'todos:', limit: 20 })).toEqualTypeOf<
  Accessor<BlazeQueryState<string>>
>();
// The getter form — a filter that follows reactive state — returns the same shape.
expectTypeOf(createBlazeQuery<string>(() => ({ prefix: 'todos:', limit: 20 }))).toEqualTypeOf<
  Accessor<BlazeQueryState<string>>
>();

{
  const page = createBlazeQuery<{ id: number }>({ prefix: 'todos:', limit: 20 });
  const state = page();
  expectTypeOf(state.status).toEqualTypeOf<'pending' | 'ready' | 'error'>();
  expectTypeOf(state.items).toEqualTypeOf<QueryResult<{ id: number }>['items']>();
  expectTypeOf(state.nextCursor).toEqualTypeOf<string | null>();
  expectTypeOf(state.total).toEqualTypeOf<number | undefined>();
  expectTypeOf(state.truncated).toEqualTypeOf<boolean | undefined>();
  expectTypeOf(state.error).toEqualTypeOf<unknown>();
  expectTypeOf(state.loadMore).toEqualTypeOf<() => void>();
  expectTypeOf(state.refresh).toEqualTypeOf<() => void>();
}

// The option bag is optional and structural, including the tiered switch.
expectTypeOf(createBlazeQuery<string>({ prefix: 'k', limit: 1 }, { throttleMs: 8 })).toEqualTypeOf<
  Accessor<BlazeQueryState<string>>
>();
expectTypeOf(createBlazeQuery<string>({ prefix: 'k', limit: 1 }, { tiered: true })).toEqualTypeOf<
  Accessor<BlazeQueryState<string>>
>();

// --- createBlazeAsyncValue ---------------------------------------------------

// The shared pending/ready/error machine as an accessor; the generic carries.
expectTypeOf(createBlazeAsyncValue('k')).toEqualTypeOf<Accessor<BlazeAsyncState<any>>>();
expectTypeOf(createBlazeAsyncValue<string>('k')).toEqualTypeOf<Accessor<BlazeAsyncState<string>>>();

{
  const state = createBlazeAsyncValue<{ id: number }>('k')();
  expectTypeOf(state.status).toEqualTypeOf<'pending' | 'ready' | 'error'>();
  expectTypeOf(state.value).toEqualTypeOf<{ id: number } | undefined>();
  expectTypeOf(state.error).toEqualTypeOf<unknown>();
  expectTypeOf(state.stale).toEqualTypeOf<boolean | undefined>();
}

// The loader defaults to `cache.getAsync` but stays overridable and structural.
expectTypeOf<CreateBlazeAsyncValueOptions<string>>()
  .toHaveProperty('load')
  .toEqualTypeOf<((key: string) => string | undefined | Promise<string | undefined>) | undefined>();
expectTypeOf(createBlazeAsyncValue<string>('k', { load: (key) => key })).toEqualTypeOf<
  Accessor<BlazeAsyncState<string>>
>();

// --- the exported type surface -----------------------------------------------

// Every failure this binding reports funnels into one source union and one handler —
// no `createCache` source, because this provider never creates a cache.
expectTypeOf<BlazeErrorSource>().toEqualTypeOf<'listener' | 'view' | 'hook' | 'imperative'>();
expectTypeOf<BlazeErrorHandler>().toEqualTypeOf<
  (error: unknown, source: BlazeErrorSource) => void
>();

// The option bags are exported, structural and optional throughout.
expectTypeOf<CreateBlazeValueOptions>()
  .toHaveProperty('throttleMs')
  .toEqualTypeOf<number | undefined>();
expectTypeOf<CreateBlazeValueOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();
expectTypeOf<CreateBlazeQueryOptions>()
  .toHaveProperty('tiered')
  .toEqualTypeOf<boolean | undefined>();
expectTypeOf<CreateBlazeQueryOptions>()
  .toHaveProperty('throttleMs')
  .toEqualTypeOf<number | undefined>();
expectTypeOf<CreateBlazeQueryOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();
expectTypeOf<CreateBlazeAsyncValueOptions<string>>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();

// `BlazeQueryState` is re-exported from this package's barrel with the same shape
// core's query result feeds — a drift would break every consumer paging through it.
expectTypeOf<BlazeQueryState<string>>()
  .toHaveProperty('items')
  .toEqualTypeOf<QueryResult<string>['items']>();

// The filter both accessor forms accept is core's own `QueryOptions`.
expectTypeOf<Parameters<typeof createBlazeQuery<string>>[0]>().toEqualTypeOf<
  QueryOptions | (() => QueryOptions)
>();
