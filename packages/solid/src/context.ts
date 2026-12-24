/**
 * `<BlazeProvider>` and `useBlaze()` — the one hand-off every other export in this
 * package reads the cache through.
 *
 * Solid's `createContext`/`useContext` is the framework-native counterpart of React's
 * context and Vue's provide/inject: a value installed by an ancestor and resolved by any
 * component beneath it during initialisation. Nothing here touches wasm or IndexedDB,
 * and no core runtime is imported — the cache arrives ready-made, so this module stays
 * safe to load anywhere a client render happens.
 *
 * @packageDocumentation
 */

import { createComponent, createContext, untrack, useContext, type JSX } from 'solid-js';
import type { BlazeCache } from '@blaze-cache/core';

import { assertClient } from './guard.js';

/** Where a failure came from, for the provider-level `onError`. */
export type BlazeErrorSource = 'listener' | 'view' | 'hook' | 'imperative';

/** Receives failures the bindings would otherwise report to `console.error`. */
export type BlazeErrorHandler = (error: unknown, source: BlazeErrorSource) => void;

/** What {@link useBlaze} returns — the provider's cache and its error dispatcher. */
export interface BlazeContextValue<V = any> {
  /** The cache this subtree reads and writes. */
  readonly cache: BlazeCache<V>;
  /**
   * The provider's dispatcher, read **at call time**: an inline arrow passed as
   * `onError` is still the one that runs, without the context value ever changing
   * identity (a changed identity would re-resolve the context for every consumer).
   */
  readonly onError: BlazeErrorHandler;
}

/** Props for {@link BlazeProvider}. */
export interface BlazeProviderProps<V = any> {
  /**
   * A cache that already exists. Created in `main.tsx` — this component never builds
   * one, so nothing here can reach core's wasm-backed root during a render pass.
   */
  cache: BlazeCache<V>;
  /** Reported instead of `console.error` for failures beneath the provider. */
  onError?: BlazeErrorHandler;
  children?: JSX.Element;
}

/**
 * The context object itself, module-private on purpose: `useBlaze()` is the supported
 * read path, and Solid's `createContext()` mints a **fresh `Symbol` per copy** of this
 * package — so a second installed copy has a different context and fails `useBlaze()`
 * with the actionable "no Blaze context" error instead of quietly cooperating with the
 * first copy through a shared key. That is the loud half of the duplicate-instance
 * contract; the shared listener registries are guarded separately by
 * `@blaze-cache/integration-core`'s `Symbol.for` version guard, which throws on skew.
 */
const BlazeContext = createContext<BlazeContextValue<any>>();

/** One dispatcher for the provider's lifetime; a handler that throws never takes down reporting. */
function makeDispatcher(read: () => BlazeErrorHandler | undefined): BlazeErrorHandler {
  return (error, source) => {
    // Read through `untrack`: the dispatcher fires from inside subscriptions, which can
    // run within an effect, and a prop getter that reads reactive state must not become
    // a dependency of whatever scope happened to deliver the error.
    const handler = untrack(read);
    if (handler === undefined) {
      console.error(`[blaze-cache] ${source} failed`, error);
      return;
    }
    try {
      handler(error, source);
    } catch (reportingFailed) {
      console.error('[blaze-cache] onError handler failed while reporting', reportingFailed);
    }
  };
}

/**
 * Supplies `cache` to every primitive beneath it.
 *
 * The cache is taken **once**, when the provider is created — Solid components run their
 * body exactly once, so pass a stable instance and start over with a new `key` above the
 * provider if you really need a different cache. Children are forwarded through a getter
 * so the `Provider` resolves them itself, exactly as Solid's compiler would.
 *
 * @example
 * ```ts
 * const cache = await createCache({ wasm, persistence: { namespace: 'app' } });
 *
 * // in main.tsx — `rootEl` is whatever Solid's render() mounts into
 * render(
 *   () => (
 *     <BlazeProvider cache={cache} onError={(error, source) => report(error, source)}>
 *       <App />
 *     </BlazeProvider>
 *   ),
 *   rootEl,
 * );
 * ```
 *
 * @throws during a server render — this binding has no server half.
 */
export function BlazeProvider<V = any>(props: BlazeProviderProps<V>): JSX.Element {
  assertClient('BlazeProvider');

  const value: BlazeContextValue<V> = {
    cache: props.cache,
    onError: makeDispatcher(() => props.onError),
  };

  // No JSX: this package is plain `tsc`, exactly like every other binding in the
  // workspace, and `createComponent(Provider, {...})` is literally what Solid's own
  // compiler emits for `<BlazeContext.Provider value={value}>…</…>`.
  return createComponent(BlazeContext.Provider, {
    value,
    get children(): JSX.Element {
      return props.children;
    },
  });
}

/**
 * The provider's cache and error dispatcher for the current subtree — what
 * `createBlazeValue`, `createBlazeQuery` and `createBlazeAsyncValue` read through.
 *
 * @throws when no `<BlazeProvider>` is above the call, or when the call has no reactive
 *   owner at all (a component, or `createRoot` in a test). A primitive that silently
 *   used no cache would fail far from its cause — at first read instead of at the
 *   missing hand-off — so the failure names the fix.
 * @throws during a server render, before anything else runs.
 */
export function useBlaze<V = any>(): BlazeContextValue<V> {
  assertClient('useBlaze');
  const value = useContext(BlazeContext);
  if (value === undefined) {
    throw new Error(
      '[blaze-cache] no Blaze context found — render this call inside ' +
        '<BlazeProvider cache={cache}>, and inside a reactive owner (a component, or ' +
        'createRoot when driving it from a test).',
    );
  }
  return value;
}
