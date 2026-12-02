/**
 * Blaze Cache — a WebAssembly client-side cache.
 *
 * The Rust core provides SIEVE eviction, per-entry TTLs and tag invalidation; this package
 * adds the browser glue: one-time wasm initialisation and optional IndexedDB persistence.
 *
 * @example
 * ```ts
 * import { createCache } from '@blaze-cache/core';
 *
 * const cache = await createCache({ capacity: 1000 });
 * cache.set('greeting', 'hello', { ttlMs: 30_000, tags: ['greeting'] });
 * ```
 *
 * @packageDocumentation
 */

export {
  BlazeCache,
  createCache,
  DEFAULT_CAPACITY,
  DEFAULT_FLUSH_DELAY_MS,
  DEFAULT_MAX_RECORDS,
} from './cache.js';
export type {
  BlazeCacheOptions,
  CachePersistenceOptions,
  CreateCacheOptions,
  IndexedDbPersistenceOptions,
} from './cache.js';

export { initBlazeWasm, loadBlazeWasm, wasmLinearMemory, wasmUrl } from './wasm.js';
export type { WasmInitInput, WasmLoadOptions, WasmSource } from './wasm.js';

export { MultiTabSync, compareVersions, HlcOrder } from './multitab.js';
export type {
  HlcStamp,
  MultiTabOptions,
  MultiTabStrategy,
  Version as MultiTabVersion,
} from './multitab.js';

export { indexedDbPersistence } from './persistence/indexeddb.js';
export type {
  CachePersistence,
  IndexedDbOptions,
  PersistedRecord,
  PersistenceActivity,
  PersistenceControl,
  PersistenceErrorPhase,
  PersistenceOptions,
  PersistenceStats,
  PersistenceWriteMode,
  PersistenceWriteOps,
  ScanFilter,
  ScanPage,
  ScanPageOptions,
  ScanRow,
} from './persistence/types.js';

export { cacheKeyHash, safeStableStringify, stableStringify } from './utils.js';

export type {
  EntrySummary,
  QueryKeysResult,
  QueryOptions,
  QueryResult,
  QueryTagFilter,
  QueryTtlRange,
  QueryValueRow,
  QueryableCache,
} from './query.js';
export { estimateValueBytes, hasIndexedConstraint } from './query.js';

export type {
  BlazeCacheLike,
  CacheChange,
  CacheEntry,
  CacheEvent,
  CacheEventListener,
  CacheEventMap,
  CacheEventType,
  CacheKeySubscriber,
  CacheListener,
  CacheManySubscriber,
  CacheMutation,
  CacheStats,
  CacheSubscribeOptions,
  CacheTagChange,
  CacheTagSubscriber,
  SetManyEntry,
  SetOptions,
  TouchOptions,
} from './types.js';
