/**
 * Shared fixtures for `@blaze-cache/pinia`'s tests.
 *
 * The suite runs in `node:test` under a happy-dom window — Pinia's plugin path goes
 * through Vue's reactivity — and against the **real** wasm cache, exactly like the other
 * bindings' suites: a stub would let a missed event, a leaked subscription or a restore
 * loop pass unnoticed, and this package is nothing *but* those three.
 *
 * `./dom.mjs` **must** stay the first import (see its own note), and test files must
 * import this module before anything that pulls in `vue`/`pinia`.
 */
import './dom.mjs';

import { readFile } from 'node:fs/promises';

import { createApp, h } from 'vue';
import { createPinia } from 'pinia';

import { createCache } from '@blaze-cache/core';
import { createBlazePlugin } from '@blaze-cache/vue';
import { blazePiniaPlugin } from '@blaze-cache/pinia';

// ------------------------------------------------------------------- fixtures

const wasmBytes = await readFile(
  new URL('../../core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url),
);

/** The raw wasm module — for tests that hand options to `createCache` themselves. */
export { wasmBytes };

/**
 * A cache over the real wasm module, with persistence off (no IndexedDB in Node) — pass
 * `indexes: true` for anything that calls `query()`.
 */
export const makeCache = (options = {}) =>
  createCache({ wasm: wasmBytes, persistence: false, ...options });

/** Lets queued microtasks (and zero-delay timers) run — the multiplexer's coalescing window. */
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** `multiplexerStats` on a cache nobody is subscribed to — the teardown baseline. */
export const EMPTY_STATS = { views: 0, asyncKeys: 0, watchedTags: 0, attached: false };

/**
 * Counts `cache.set` calls — how a test proves the restore writes nothing and that a
 * redundant state change stays write-free.
 *
 * Returns the counter's getter; the patch is installed on the cache instance itself, so
 * every caller (the plugin, the test, the multiplexer) sees the same instrumented method.
 */
export function countWrites(cache) {
  const original = cache.set;
  let writes = 0;
  cache.set = function set(...args) {
    writes += 1;
    return original.apply(this, args);
  };
  return {
    get writes() {
      return writes;
    },
    restore() {
      cache.set = original;
    },
  };
}

// ------------------------------------------------------------------- mounting

/**
 * An app with both bindings installed: the Vue plugin carrying `cache`, and a Pinia
 * instance running `blazePiniaPlugin`.
 *
 * Nothing is mounted — stores are created from the test, outside any component, which is
 * the awkward case the plugin has to solve anyway (`app.runWithContext` for `inject`).
 */
export function installBlaze(cache, pluginOptions) {
  const app = createApp({ render: () => null });
  app.use(createBlazePlugin(cache, pluginOptions));
  const pinia = createPinia().use(blazePiniaPlugin);
  app.use(pinia);
  return { app, pinia };
}

/**
 * Mounts a component that creates the store in its `setup`, plus a handle that tears the
 * app down — component *and* root — while the store (and its binding) outlives both.
 *
 * This is the shape that catches two different mistakes at once: cleanup tied to the
 * component's effect scope instead of the store's (the binding would die with the
 * component), and a `$subscribe` writer registered without `detached: true` (Pinia would
 * then drop it when the scope around it goes, and the store would silently stop
 * persisting).
 */
export function mountStore(cache, useStore, pluginOptions) {
  const container = document.createElement('div');
  document.body.appendChild(container);

  let store;
  let alive = true;
  const app = createApp({
    setup: () => () => h(Child),
  });
  app.use(createBlazePlugin(cache, pluginOptions));
  const pinia = createPinia().use(blazePiniaPlugin);
  app.use(pinia);

  const Child = {
    setup() {
      store = useStore(pinia);
      return () => null;
    },
  };
  app.mount(container);

  return {
    app,
    pinia,
    container,
    /** The store the component created — still live after the component goes away. */
    store: () => store,
    unmount() {
      if (!alive) return; // idempotent — a suite may tear down defensively
      alive = false;
      app.unmount();
      container.remove();
    },
  };
}

/**
 * The plugin's cache key for a store: `pinia:<store>$<record>`, mirroring the default
 * `blaze.key` of `'state'`.
 */
export const keyFor = (storeId, recordId = 'state') => `pinia:${storeId}$${recordId}`;

/** The plugin's tag set for a store, minus any `blaze.tags` the store added. */
export const tagsFor = (storeId) => ['framework', 'pinia', `pinia:${storeId}`];
