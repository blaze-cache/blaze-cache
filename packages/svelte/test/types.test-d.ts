/**
 * Type-level contracts for the context hand-off, the store and the query store —
 * asserted by the compiler under `moduleResolution: Bundler` (this file, against
 * workspace sources) and, via the package's `test` script, under `Node16` against the
 * built `exports` map.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 * The runes module has its own file (`types.runes.test-d.ts`) — it needs the `/runes`
 * declaration, which the build only produces on Svelte 5, so the Node16 leg (which the
 * Svelte 4 CI job also runs) stays classic-only.
 */
import { expectTypeOf } from 'expect-type';
import type { Readable } from 'svelte/store';

import type { BlazeCache, QueryResult } from '@blaze-cache/core';
import {
  BLAZE_CONTEXT_KEY,
  blazeQueryStore,
  blazeStore,
  getBlazeContext,
  setBlazeContext,
  type BlazeContext,
  type BlazeErrorHandler,
  type BlazeQueryState,
  type BlazeQueryStoreOptions,
  type BlazeStoreOptions,
} from '@blaze-cache/svelte';

declare const cache: BlazeCache<string>;

// --- context ------------------------------------------------------------------

// The hand-off returns the context it installed; the generic follows the cache's value.
expectTypeOf(setBlazeContext(cache)).toEqualTypeOf<BlazeContext<string>>();
expectTypeOf(setBlazeContext<string>(cache)).toEqualTypeOf<BlazeContext<string>>();
{
  const context = setBlazeContext(cache, {
    onError: (error: unknown, source) => {
      expectTypeOf(error).toEqualTypeOf<unknown>();
      expectTypeOf(source).toEqualTypeOf<'listener' | 'view' | 'hook' | 'imperative'>();
    },
  });
  expectTypeOf(context.cache).toEqualTypeOf<BlazeCache<string>>();
  expectTypeOf(context.onError).toEqualTypeOf<BlazeErrorHandler>();
}

// The reader: generic in, context out (and it throws at runtime when nothing was set).
expectTypeOf(getBlazeContext()).toEqualTypeOf<BlazeContext<any>>();
expectTypeOf(getBlazeContext<{ id: number }>()).toEqualTypeOf<BlazeContext<{ id: number }>>();

// The key is a `unique symbol` (TS narrows `Symbol.for` on a `const`) — assignable to
// `symbol`, so it slots into any generic context key without a cast.
expectTypeOf(BLAZE_CONTEXT_KEY).toMatchTypeOf<symbol>();

// --- blazeStore ---------------------------------------------------------------

// A readable of the value, `undefined` until a record exists; the generic carries.
expectTypeOf(blazeStore('k')).toEqualTypeOf<Readable<any>>();
expectTypeOf(blazeStore<string>('k')).toEqualTypeOf<Readable<string | undefined>>();
expectTypeOf(blazeStore<{ id: number }>('k')).toEqualTypeOf<Readable<{ id: number } | undefined>>();

// The option bag is optional and structural.
expectTypeOf(blazeStore<string>('k', { throttleMs: 16 })).toEqualTypeOf<
  Readable<string | undefined>
>();
expectTypeOf(blazeStore<string>('k', { onError: (error: unknown) => void 0 })).toEqualTypeOf<
  Readable<string | undefined>
>();

// --- blazeQueryStore ----------------------------------------------------------

// A live page as a readable; status carries the tiered `pending` the sync path cannot make.
expectTypeOf(blazeQueryStore({ prefix: 'k', limit: 1 })).toEqualTypeOf<
  Readable<BlazeQueryState<any>>
>();
expectTypeOf(blazeQueryStore<string>({ prefix: 'todos:', limit: 20 })).toEqualTypeOf<
  Readable<BlazeQueryState<string>>
>();

// The page's fields and its two controls.
declare const state: BlazeQueryState<{ id: number }>;
expectTypeOf(state.status).toEqualTypeOf<'pending' | 'ready' | 'error'>();
expectTypeOf(state.items).toEqualTypeOf<QueryResult<{ id: number }>['items']>();
expectTypeOf(state.nextCursor).toEqualTypeOf<string | null>();
expectTypeOf(state.total).toEqualTypeOf<number | undefined>();
expectTypeOf(state.truncated).toEqualTypeOf<boolean | undefined>();
expectTypeOf(state.error).toEqualTypeOf<unknown>();
expectTypeOf(state.loadMore).toEqualTypeOf<() => void>();
expectTypeOf(state.refresh).toEqualTypeOf<() => void>();

// Options: the tiered switch, the coalescing window and the error escape hatch.
expectTypeOf(blazeQueryStore<string>({ prefix: 'k', limit: 5 }, { tiered: true })).toEqualTypeOf<
  Readable<BlazeQueryState<string>>
>();
expectTypeOf(blazeQueryStore<string>({ prefix: 'k', limit: 5 }, { throttleMs: 8 })).toEqualTypeOf<
  Readable<BlazeQueryState<string>>
>();
expectTypeOf(
  blazeQueryStore<string>({ prefix: 'k', limit: 5 }, { onError: (error: unknown) => void 0 }),
).toEqualTypeOf<Readable<BlazeQueryState<string>>>();

// The option types themselves are exported for consumers annotating their own helpers.
expectTypeOf<BlazeStoreOptions['throttleMs']>().toEqualTypeOf<number | undefined>();
expectTypeOf<BlazeQueryStoreOptions['tiered']>().toEqualTypeOf<boolean | undefined>();
