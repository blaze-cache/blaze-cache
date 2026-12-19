'use client';

/**
 * `@blaze-cache/next` — Next.js (App Router) bindings for Blaze Cache.
 *
 * One provider that bridges the server's records into the client's cache, a hydration
 * gate, and the hooks — re-exported from `@blaze-cache/react`, so a Next app needs this
 * one package at the import site:
 *
 * | Export | What it gives you |
 * | --- | --- |
 * | {@link BlazeCacheProvider} | the cache: snapshot window first, real wasm cache from the first effect |
 * | {@link useBlazeHydrated} | `true` once the snapshot restore + IndexedDB hydrate have reconciled |
 * | `useBlazeValue` / `useBlazePeek` | a live value (reactive / side-effect-free) |
 * | `useBlazeQueryState` | a filter page that re-runs on mutations, with paging |
 * | `useBlazeAsyncValue` | the pending/ready/error state, Suspense optional |
 * | `useBlazeSet` / `useBlazeInvalidate` / `useBlazeFlush` / `useBlazeCache` | the imperative verbs |
 *
 * The fetch wrapper lives on its own subpath — `@blaze-cache/next/fetch` — because it
 * pulls in `@blaze-cache/fetch`, which reaches core's root for key hashing. The root
 * entry never imports core statically: a server render of these client components loads
 * no wasm and touches no IndexedDB.
 *
 * @packageDocumentation
 */

export { BlazeCacheProvider, useBlazeHydrated } from './provider.js';
export type { BlazeCacheProviderProps } from './provider.js';

// The hook surface, re-exported so a Next app imports from one place. These are the same
// functions `@blaze-cache/react` ships — same context, same multiplexer, no second copy
// of anything (the peer dependency is what keeps it that way).
export {
  useBlazeAsyncValue,
  useBlazeCache,
  useBlazeFlush,
  useBlazeInvalidate,
  useBlazePeek,
  useBlazeQueryState,
  useBlazeSet,
  useBlazeValue,
} from '@blaze-cache/react';
export type {
  BlazeAsyncState,
  BlazeContextValue,
  BlazeErrorHandler,
  BlazeErrorSource,
  BlazeInvalidators,
  BlazeQueryState,
  UseBlazeAsyncValueOptions,
  UseBlazeQueryStateOptions,
  UseBlazeValueOptions,
} from '@blaze-cache/react';
