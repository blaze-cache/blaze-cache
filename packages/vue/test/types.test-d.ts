/**
 * Type-level contracts for the plugin and the composables — asserted by the compiler
 * under `moduleResolution: Bundler` (this file, against workspace sources) and, via the
 * package's `test` script, under `Node16` against the built `exports` map.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 */
import { expectTypeOf } from 'expect-type';
import type { App, InjectionKey, ShallowRef } from 'vue';

import type { BlazeCache, BlazeCacheOptions, QueryResult } from '@blaze-cache/core';
import {
  BLAZE_INJECTION_KEY,
  createBlazePlugin,
  type BlazeContext,
  type BlazeErrorHandler,
  type BlazeErrorSource,
  type BlazeInjection,
  type BlazePlugin,
  type BlazePluginOptions,
  type BlazeQueryState,
  trigger,
  useBlaze,
  useBlazeContext,
  useBlazeQuery,
  useBlazeTag,
  useBlazeValue,
  type UseBlazeQueryOptions,
  type UseBlazeTagOptions,
  type UseBlazeValueOptions,
} from '@blaze-cache/vue';

// --- useBlaze ---------------------------------------------------------------

// The injected cache, generically typed and never nullable (a missing plugin throws).
expectTypeOf(useBlaze()).toEqualTypeOf<BlazeCache<any>>();
expectTypeOf(useBlaze<string>()).toEqualTypeOf<BlazeCache<string>>();

// The context every composable reads through: cache plus dispatcher.
{
  const context = useBlazeContext<{ id: number }>();
  expectTypeOf(context).toEqualTypeOf<BlazeContext<{ id: number }>>();
  expectTypeOf(context.cache).toEqualTypeOf<BlazeCache<{ id: number }>>();
  expectTypeOf(context.onError).toEqualTypeOf<BlazeErrorHandler>();
}

// --- useBlazeValue ----------------------------------------------------------

// A shallowRef of the value, `undefined` until a record exists; the generic carries.
expectTypeOf(useBlazeValue('k')).toEqualTypeOf<ShallowRef<any>>();
expectTypeOf(useBlazeValue<string>('k')).toEqualTypeOf<ShallowRef<string | undefined>>();
expectTypeOf(useBlazeValue<{ id: number }>('k')).toEqualTypeOf<
  ShallowRef<{ id: number } | undefined>
>();

// The option bag is optional and structural.
expectTypeOf(useBlazeValue<string>('k', { throttleMs: 16 })).toEqualTypeOf<
  ShallowRef<string | undefined>
>();
expectTypeOf(useBlazeValue<string>('k', { onError: (error: unknown) => void 0 })).toEqualTypeOf<
  ShallowRef<string | undefined>
>();

// --- trigger ----------------------------------------------------------------

// The in-place escape hatch: one shallowRef in, a notification out.
expectTypeOf(trigger<string>).toEqualTypeOf<(ref: ShallowRef<string>) => void>();

// --- useBlazeQuery ----------------------------------------------------------

// A live page as a shallowRef; status is ready-or-error (a setup failure throws instead).
expectTypeOf(useBlazeQuery({ prefix: 'k', limit: 1 })).toEqualTypeOf<
  ShallowRef<BlazeQueryState<any>>
>();
expectTypeOf(useBlazeQuery<string>({ prefix: 'todos:', limit: 20 })).toEqualTypeOf<
  ShallowRef<BlazeQueryState<string>>
>();
// The getter form — a filter that follows reactive state — returns the same shape.
expectTypeOf(useBlazeQuery<string>(() => ({ prefix: 'todos:', limit: 20 }))).toEqualTypeOf<
  ShallowRef<BlazeQueryState<string>>
>();

{
  const page = useBlazeQuery<{ id: number }>({ prefix: 'todos:', limit: 20 });
  expectTypeOf(page.value.status).toEqualTypeOf<'ready' | 'error'>();
  expectTypeOf(page.value.items).toEqualTypeOf<QueryResult<{ id: number }>['items']>();
  expectTypeOf(page.value.nextCursor).toEqualTypeOf<string | null>();
  expectTypeOf(page.value.total).toEqualTypeOf<number | undefined>();
  expectTypeOf(page.value.truncated).toEqualTypeOf<boolean | undefined>();
  expectTypeOf(page.value.error).toEqualTypeOf<unknown>();
  expectTypeOf(page.value.loadMore).toEqualTypeOf<() => void>();
  expectTypeOf(page.value.refresh).toEqualTypeOf<() => void>();
}

// The option bag stays structural.
expectTypeOf(useBlazeQuery<string>({ prefix: 'k', limit: 1 }, { throttleMs: 8 })).toEqualTypeOf<
  ShallowRef<BlazeQueryState<string>>
>();
expectTypeOf(
  useBlazeQuery<string>({ prefix: 'k', limit: 1 }, { onError: (error: unknown) => void 0 }),
).toEqualTypeOf<ShallowRef<BlazeQueryState<string>>>();

// --- useBlazeTag ------------------------------------------------------------

// The tag's key set as a membership-stable readonly array.
expectTypeOf(useBlazeTag('t')).toEqualTypeOf<ShallowRef<readonly string[]>>();
expectTypeOf(useBlazeTag('t', { throttleMs: 4 })).toEqualTypeOf<ShallowRef<readonly string[]>>();
expectTypeOf(useBlazeTag('t', { onError: (error: unknown) => void 0 })).toEqualTypeOf<
  ShallowRef<readonly string[]>
>();

// --- createBlazePlugin ------------------------------------------------------

// All three sources fit — a ready-made cache, plain creation options, or a factory.
expectTypeOf<Parameters<typeof createBlazePlugin<string>>[0]>().toEqualTypeOf<
  BlazeCache<string> | BlazeCacheOptions | (() => Promise<BlazeCache<string>>)
>();
expectTypeOf<BlazeCache<string>>().toMatchTypeOf<Parameters<typeof createBlazePlugin<string>>[0]>();
expectTypeOf<BlazeCacheOptions>().toMatchTypeOf<Parameters<typeof createBlazePlugin<string>>[0]>();
expectTypeOf<() => Promise<BlazeCache<string>>>().toMatchTypeOf<
  Parameters<typeof createBlazePlugin<string>>[0]
>();

// The options bag is optional and its handler carries both arguments.
expectTypeOf<Parameters<typeof createBlazePlugin>[1]>().toEqualTypeOf<
  BlazePluginOptions | undefined
>();
expectTypeOf<BlazePluginOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<BlazeErrorHandler | undefined>();

// What it returns: a Vue plugin plus the `ready` handle to await before mounting.
declare const someCache: BlazeCache<string>;
{
  const plugin = createBlazePlugin(someCache);
  expectTypeOf(plugin).toEqualTypeOf<BlazePlugin<string>>();
  expectTypeOf(plugin.ready).toEqualTypeOf<Promise<BlazeCache<string>>>();
  expectTypeOf(plugin.install).toEqualTypeOf<(app: App) => void>();
}

// --- the exported type surface ----------------------------------------------

// Every failure the bindings report funnels into one source union and one handler.
expectTypeOf<BlazeErrorSource>().toEqualTypeOf<
  'createCache' | 'listener' | 'view' | 'hook' | 'imperative'
>();
expectTypeOf<BlazeErrorHandler>().toEqualTypeOf<
  (error: unknown, source: BlazeErrorSource) => void
>();

// The injection key is typed to the injection it carries, and the injection is public.
expectTypeOf(BLAZE_INJECTION_KEY).toEqualTypeOf<InjectionKey<BlazeInjection<any>>>();
expectTypeOf<BlazeInjection<string>>()
  .toHaveProperty('cache')
  .toEqualTypeOf<ShallowRef<BlazeCache<string> | null>>();
expectTypeOf<BlazeInjection<string>>().toHaveProperty('onError').toEqualTypeOf<BlazeErrorHandler>();
expectTypeOf<BlazeInjection<string>>()
  .toHaveProperty('failure')
  .toEqualTypeOf<{ error: unknown } | null>();

// The option bags are exported, structural and optional throughout.
expectTypeOf<UseBlazeValueOptions>()
  .toHaveProperty('throttleMs')
  .toEqualTypeOf<number | undefined>();
expectTypeOf<UseBlazeValueOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();
expectTypeOf<UseBlazeQueryOptions>()
  .toHaveProperty('throttleMs')
  .toEqualTypeOf<number | undefined>();
expectTypeOf<UseBlazeQueryOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();
expectTypeOf<UseBlazeTagOptions>().toHaveProperty('throttleMs').toEqualTypeOf<number | undefined>();
expectTypeOf<UseBlazeTagOptions>()
  .toHaveProperty('onError')
  .toEqualTypeOf<((error: unknown) => void) | undefined>();

// `BlazeQueryState` is re-exported from this package's barrel with the same shape core's
// query result feeds — a drift would break every consumer paging through it.
expectTypeOf<BlazeQueryState<string>>()
  .toHaveProperty('items')
  .toEqualTypeOf<QueryResult<string>['items']>();
