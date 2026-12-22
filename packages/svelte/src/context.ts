/**
 * The context hand-off: `setBlazeContext(cache)` in the root component, and what every
 * other export in this package reads the cache through.
 *
 * Svelte's `setContext`/`getContext` is the framework-native counterpart of Vue's
 * provide/inject — a value installed once at the top of the tree and resolved by any
 * component beneath it during initialisation (a component may read what it set itself).
 * The key is a `Symbol.for(...)` so two installed copies of this package still meet in
 * the same context, exactly like the injection key in `@blaze-cache/vue`.
 *
 * Nothing here touches wasm or IndexedDB, and nothing is imported from core's runtime
 * root: the cache arrives ready-made, so this module stays safe to load during a server
 * render.
 *
 * @packageDocumentation
 */

import { getContext, setContext } from 'svelte';
import type { BlazeCache } from '@blaze-cache/core';

/** Where a failure came from, for the context-level `onError`. */
export type BlazeErrorSource = 'listener' | 'view' | 'hook' | 'imperative';

/** Receives failures the bindings would otherwise report to `console.error`. */
export type BlazeErrorHandler = (error: unknown, source: BlazeErrorSource) => void;

/** What `setBlazeContext()` installs and every other export reads. */
export interface BlazeContext<V = any> {
  readonly cache: BlazeCache<V>;
  /** The context's error dispatcher — what stores fall back to without their own `onError`. */
  readonly onError: BlazeErrorHandler;
}

/**
 * The context key — `Symbol.for` so two installed copies of this package still find each
 * other's context. The dual-instance guard on `@blaze-cache/integration-core` protects
 * the shared listener registries; this protects the app-level hand-off.
 */
export const BLAZE_CONTEXT_KEY = Symbol.for('blaze-cache.svelte');

/** Options for {@link setBlazeContext}. */
export interface SetBlazeContextOptions {
  /** Reported instead of `console.error` for failures under this context. */
  onError?: BlazeErrorHandler;
}

/** One dispatcher for the context's lifetime; a handler that throws never takes down reporting. */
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
 * Installs `cache` as the Blaze context of the current component tree — call it in the
 * root component's `<script>`, before anything beneath it calls `blazeStore(...)` or
 * `blazeQueryStore(...)`. A component may also read what it set itself.
 *
 * The cache must be ready-made (create it in `hooks.client.ts`/`main.ts` with
 * `await createCache(...)`): there is no async creation path here, because a Svelte
 * component cannot await one during initialisation.
 *
 * @example
 * ```svelte
 * <script>
 *   import { setBlazeContext } from '@blaze-cache/svelte';
 *   export let cache; // handed down from the layout / entry point
 *   setBlazeContext(cache);
 * </script>
 * ```
 *
 * @returns the installed context, for imperative reads (`getBlazeContext()` from plain
 *   code that runs during initialisation).
 */
export function setBlazeContext<V = any>(
  cache: BlazeCache<V>,
  options?: SetBlazeContextOptions,
): BlazeContext<V> {
  const context: BlazeContext<V> = { cache, onError: makeDispatcher(options?.onError) };
  setContext(BLAZE_CONTEXT_KEY, context);
  return context;
}

/**
 * The context `setBlazeContext()` installed — what `blazeStore()` and `blazeQueryStore()`
 * read the cache through.
 *
 * @throws when no ancestor called `setBlazeContext(...)`. A store that silently used no
 *   cache would fail far from its cause — at first read instead of at the missing
 *   hand-off — so the failure names the fix.
 */
export function getBlazeContext<V = any>(): BlazeContext<V> {
  const context = getContext<BlazeContext<V> | undefined>(BLAZE_CONTEXT_KEY);
  if (context === undefined) {
    throw new Error(
      '[blaze-cache] no Blaze context found — call setBlazeContext(cache) in the root ' +
        "component's <script> before using blazeStore()/blazeQueryStore().",
    );
  }
  return context;
}
