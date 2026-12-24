/**
 * Solid bindings for Blaze Cache — a **client-only** provider, signal-backed value and
 * query accessors over the shared subscription multiplexer. Any number of components on
 * the same page still hold exactly one wildcard listener per cache, and disposing the
 * last owner removes it.
 *
 * Solid is the one binding with no server half: every entry point throws during a server
 * render (`isServer` from `solid-js/web`) instead of half-working, so `renderToString()`
 * with this package is not supported and SolidStart stays a 0.7.0 target. Read paths hand
 * back the cache's own reference — Solid signals compare by reference, so identity is
 * preserved without a clone or a proxy.
 *
 * | Export | What it is |
 * | --- | --- |
 * | `BlazeProvider` | the context hand-off; takes a ready-made cache |
 * | `useBlaze()` | the installed context (throws when missing) |
 * | `createBlazeValue(key)` | the live value at `key` as an `Accessor` |
 * | `createBlazeQuery(filter)` | a live paged query: `items`/`nextCursor`/`loadMore`/`refresh` |
 * | `createBlazeAsyncValue(key)` | the tiered pending/ready/error state as an `Accessor` |
 *
 * @packageDocumentation
 */

export { BlazeProvider, useBlaze } from './context.js';
export type {
  BlazeContextValue,
  BlazeErrorHandler,
  BlazeErrorSource,
  BlazeProviderProps,
} from './context.js';
export { createBlazeValue } from './value.js';
export type { CreateBlazeValueOptions } from './value.js';
export { createBlazeQuery } from './query.js';
export type { BlazeQueryState, CreateBlazeQueryOptions } from './query.js';
export { createBlazeAsyncValue } from './async.js';
export type { CreateBlazeAsyncValueOptions } from './async.js';
