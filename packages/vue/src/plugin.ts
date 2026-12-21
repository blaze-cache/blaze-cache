/**
 * `createBlazePlugin()` — the Vue plugin that puts a Blaze Cache into an app's injection
 * graph — and `useBlaze()`, the composable every other export reads it through.
 *
 * The plugin never touches wasm at module scope: the cache-type imports are type-only
 * (they erase), and the options/factory path defers even the *import* of
 * `@blaze-cache/core`'s runtime root to the moment creation actually starts. An app that
 * passes a ready-made cache never reaches core through this package at all.
 *
 * @packageDocumentation
 */

import {
  getCurrentScope,
  inject,
  onScopeDispose,
  shallowRef,
  type App,
  type InjectionKey,
  type ShallowRef,
} from 'vue';
import type { BlazeCache, BlazeCacheOptions } from '@blaze-cache/core';

/** Where a failure came from, for the plugin-level `onError`. */
export type BlazeErrorSource = 'createCache' | 'listener' | 'view' | 'hook' | 'imperative';

/** Receives failures the bindings would otherwise report to `console.error`. */
export type BlazeErrorHandler = (error: unknown, source: BlazeErrorSource) => void;

/**
 * What `createBlazePlugin()` puts in the app's injection graph.
 *
 * `cache` is a `shallowRef` because the options/factory path resolves asynchronously.
 * The public composables narrow it through `useBlaze()` — which throws while it is still
 * `null` — so consumers never see the interim state.
 */
export interface BlazeInjection<V = any> {
  /** The app's cache, or `null` while an options/factory source is still creating it. */
  readonly cache: ShallowRef<BlazeCache<V> | null>;
  /** The plugin's error dispatcher — what composables fall back to without their own `onError`. */
  readonly onError: BlazeErrorHandler;
  /** Set when creation failed, so `useBlaze()` rethrows the original error, not a stand-in. */
  failure: { error: unknown } | null;
}

/**
 * The injection key — `Symbol.for` so two installed copies of this package still find
 * each other's `provide`. The dual-instance guard on `@blaze-cache/integration-core`
 * protects the shared listener registries; this protects the app-level handoff.
 */
export const BLAZE_INJECTION_KEY: InjectionKey<BlazeInjection<any>> = Symbol.for('blaze-cache.vue');

/** Options for {@link createBlazePlugin}. */
export interface BlazePluginOptions {
  /** Reported instead of thrown/`console.error` for failures under this plugin. */
  onError?: BlazeErrorHandler;
}

/** What {@link createBlazePlugin} returns: a Vue plugin plus its `ready` handle. */
export interface BlazePlugin<V = any> {
  install(app: App): void;
  /**
   * Resolves with the cache once `source` has produced it — already resolved when a
   * ready-made cache was passed.
   *
   * Await it before `app.mount()` when `source` was options or a factory: `useBlaze()`
   * throws until it settles, which is this binding's equivalent of React's provider
   * `fallback` (a component must not render before its cache exists).
   */
  readonly ready: Promise<BlazeCache<V>>;
}

/** A cache instance is recognized by the read/write surface every cache has. */
function isCache<V>(
  source: BlazeCache<V> | BlazeCacheOptions | (() => Promise<BlazeCache<V>>),
): source is BlazeCache<V> {
  return (
    typeof source === 'object' &&
    source !== null &&
    typeof (source as BlazeCache<V>).set === 'function' &&
    typeof (source as BlazeCache<V>).peek === 'function'
  );
}

/** One dispatcher for the plugin's lifetime; a handler that throws never takes down reporting. */
function makeDispatcher(onError: BlazeErrorHandler | undefined): BlazeErrorHandler {
  return (error, source) => {
    if (onError === undefined) {
      console.error(`[blaze-cache] ${source} failed`, error);
      return;
    }
    try {
      onError(error, source);
    } catch (reportingFailed) {
      console.error('[blaze-cache] onError handler failed while reporting', reportingFailed);
    }
  };
}

/**
 * Supplies a cache to every component beneath the app.
 *
 * Pass either a ready-made `cache` (the recommended path: create it in `main.ts` with a
 * top-level `await createCache(...)` and hand it over), the options for `createCache`, or
 * a factory that returns one. With the latter two, creation starts immediately and
 * finishes asynchronously — `await plugin.ready` before `app.mount()`.
 *
 * @example
 * ```ts
 * const cache = await createCache({ persistence: false });
 * const app = createApp(Root);
 * app.use(createBlazePlugin(cache));
 * app.mount('#app');
 * ```
 */
export function createBlazePlugin<V = any>(
  source: BlazeCache<V> | BlazeCacheOptions | (() => Promise<BlazeCache<V>>),
  options?: BlazePluginOptions,
): BlazePlugin<V> {
  const onError = makeDispatcher(options?.onError);
  const cache = shallowRef<BlazeCache<V> | null>(null);
  const injection: BlazeInjection<V> = { cache, onError, failure: null };

  let ready: Promise<BlazeCache<V>>;
  if (isCache(source)) {
    cache.value = source;
    ready = Promise.resolve(source);
  } else {
    // Dynamic, not static: nothing loads core's wasm-backed root unless this plugin is
    // actually asked to build a cache — and a server render, where nothing awaits `ready`,
    // never even asks.
    ready =
      typeof source === 'function'
        ? source()
        : import('@blaze-cache/core').then((core) => core.createCache<V>(source));
    ready.then(
      (next) => {
        cache.value = next;
      },
      (error) => {
        injection.failure = { error };
        onError(error, 'createCache');
      },
    );
  }

  return {
    ready,
    install(app: App): void {
      app.provide(BLAZE_INJECTION_KEY, injection);
    },
  };
}

/** What every composable in this package reads from: the narrowed cache plus its dispatcher. */
export interface BlazeContext<V> {
  readonly cache: BlazeCache<V>;
  readonly onError: BlazeErrorHandler;
}

/**
 * The injected cache for the current app, narrowed to non-null.
 *
 * @throws when there is no `createBlazePlugin` above, when creation failed (the original
 *   error), or when creation is still in flight (naming `ready`) — a composable that
 *   silently used no cache would fail far from its cause.
 */
export function useBlazeContext<V = any>(): BlazeContext<V> {
  const injection = inject(BLAZE_INJECTION_KEY, null);
  if (injection === null) {
    throw new Error(
      '[blaze-cache] this composable must run inside an app installed with ' +
        'createBlazePlugin(...) — no cache was injected.',
    );
  }
  if (injection.failure !== null) throw injection.failure.error;
  const cache = injection.cache.value;
  if (cache === null) {
    throw new Error(
      '[blaze-cache] the plugin is still creating its cache — await the plugin’s `ready` ' +
        'before mounting the app, or pass a ready-made cache to createBlazePlugin().',
    );
  }
  return { cache, onError: injection.onError };
}

/**
 * The cache the current app was installed with.
 *
 * @example
 * ```ts
 * const cache = useBlaze();
 * cache.invalidateTags('vue');
 * ```
 */
export function useBlaze<V = any>(): BlazeCache<V> {
  return useBlazeContext<V>().cache;
}

/**
 * Ties `stop` to the current effect scope, so a composable's subscription dies exactly
 * when its component/scope is disposed — the zero-listeners contract, enforced by
 * `getCurrentScope()`/`onScopeDispose` rather than by the caller remembering.
 *
 * Outside a scope (a composable called from plain code) there is nothing to tie it to,
 * so the leak is announced instead of silent.
 */
export function disposeOnScopeEnd(stop: () => void): void {
  if (getCurrentScope() === undefined) {
    console.warn(
      '[blaze-cache] this composable was called outside an effect scope — its ' +
        'subscription will never be disposed.',
    );
    return;
  }
  onScopeDispose(stop);
}
