/**
 * `@blaze-cache/react` — React bindings for Blaze Cache.
 *
 * A provider that owns (or receives) one cache, and hooks built on
 * `useSyncExternalStore` over the **shared** subscription multiplexer from
 * `@blaze-cache/integration-core`: any number of components, providers and other
 * frameworks on the same page still hold exactly one wildcard listener per cache, and the
 * last unmount removes it.
 *
 * Nothing here initialises wasm, touches IndexedDB or imports `@blaze-cache/core`'s
 * runtime at module scope — even a provider asked to `createCache` defers core's import
 * to the effect that builds the cache, so a server render never reaches it.
 *
 * | Hook | What it gives you |
 * | --- | --- |
 * | {@link BlazeProvider} / {@link useBlazeCache} | the cache and its error sink, via context |
 * | {@link useBlazeValue} / {@link useBlazePeek} | a live value (reactive / side-effect-free) |
 * | {@link useBlazeQueryState} | a filter page that re-runs on mutations, with paging |
 * | {@link useBlazeAsyncValue} | the tiered pending/ready/error state, Suspense optional |
 * | {@link useBlazeSet} / {@link useBlazeInvalidate} / {@link useBlazeFlush} | the imperative verbs |
 *
 * Not sure which package you want? `@blaze-cache/react-query` adapts TanStack Query and
 * `@blaze-cache/swr` adapts SWR — they mirror *those libraries'* query caches through
 * Blaze. This package has no third-party query layer: the cache **is** the source of
 * truth.
 *
 * @packageDocumentation
 */

export { BlazeProvider, useBlazeCache } from './context.js';
export type {
  BlazeContextValue,
  BlazeErrorHandler,
  BlazeErrorSource,
  BlazeProviderProps,
} from './context.js';

export { useBlazePeek, useBlazeValue } from './value.js';
export type { UseBlazeValueOptions } from './value.js';

export { useBlazeQueryState } from './query.js';
export type { BlazeQueryState, UseBlazeQueryStateOptions } from './query.js';

export { useBlazeAsyncValue } from './async.js';
export type { UseBlazeAsyncValueOptions } from './async.js';
// `useBlazeAsyncValue` returns this state; re-export it so a consumer never has to
// import the peer package just to name the type.
export type { BlazeAsyncState } from '@blaze-cache/integration-core';

export { useBlazeFlush, useBlazeInvalidate, useBlazeSet } from './imperative.js';
export type { BlazeInvalidators } from './imperative.js';
