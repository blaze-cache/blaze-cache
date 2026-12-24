/**
 * Shared fixtures for `@blaze-cache/solid`'s tests.
 *
 * The suite runs in `node:test` under `--conditions=browser` — the export condition a
 * client build honours, so `solid-js/web` resolves the browser build and `isServer` is
 * `false`, exactly as in an app — and against the **real** wasm cache, like every other
 * binding's suites: a stub would let a missed event or a leaked subscription pass
 * unnoticed, and this package is nothing *but* subscriptions.
 *
 * Deliberately no DOM and no happy-dom: Solid's reactive core runs headless, `createRoot`
 * models a mount and disposing it models an unmount, which is all an accessor needs. The
 * `onCleanup` each accessor registers is exactly what the teardown assertions watch.
 */
import { readFile } from 'node:fs/promises';

import { createComponent, createRoot } from 'solid-js';

import { createCache } from '@blaze-cache/core';
import { BlazeProvider } from '@blaze-cache/solid';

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

/** A fresh object each call, so `Object.is` comparisons are meaningful. */
export const obj = (value) => ({ value });

/** `multiplexerStats` on a cache nobody is subscribed to — the teardown baseline. */
export const EMPTY_STATS = { views: 0, asyncKeys: 0, watchedTags: 0, attached: false };

// ------------------------------------------------------------------- mounting

/**
 * Runs `run` inside a `<BlazeProvider>` under its own `createRoot` — a real reactive
 * owner, so `useBlaze()` resolves and every accessor's `onCleanup` fires on `unmount()`.
 *
 * A throw from `run` propagates straight out of `createRoot` (that is how the
 * setup-error test sees core's own message), so there is deliberately no error capture
 * here: a binding failure is the subject under test, not something to swallow.
 *
 * Returns whatever `run` returned, plus an idempotent `unmount()`.
 */
export function mount(cache, run) {
  let ctx;
  let alive = true;
  const dispose = createRoot((d) => {
    createComponent(BlazeProvider, {
      cache,
      get children() {
        return createComponent(() => {
          ctx = run();
          return null;
        }, {});
      },
    });
    return d;
  });

  return {
    /** What `run` returned — the accessors under test. */
    get ctx() {
      return ctx;
    },
    unmount() {
      if (!alive) return; // idempotent: a suite may tear down twice
      alive = false;
      dispose();
    },
  };
}
