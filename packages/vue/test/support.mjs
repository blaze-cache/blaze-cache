/**
 * Shared fixtures for `@blaze-cache/vue`'s tests.
 *
 * The suite runs in `node:test` under a happy-dom window — Vue's runtime mounts through
 * a real DOM — and against the **real** wasm cache, exactly like integration-core's
 * suites: a stub would let a missed event or a leaked subscription pass unnoticed, and
 * this package is nothing *but* subscriptions.
 *
 * `./dom.mjs` **must** stay the first import: `@vue/runtime-dom` captures `document` at
 * module scope, so the happy-dom window has to exist before `vue` evaluates.
 */
import './dom.mjs';

import { readFile } from 'node:fs/promises';

import { createApp, h, nextTick } from 'vue';

import { createCache } from '@blaze-cache/core';
import { createBlazePlugin } from '@blaze-cache/vue';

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

export { nextTick };

// ------------------------------------------------------------------- mounting

/**
 * Mounts a component whose `setup` runs `run` inside the app's injection graph — the
 * composables under test therefore get a real effect scope (so `onScopeDispose` fires on
 * `unmount`) and a real `provide` chain (so `useBlaze()` resolves).
 *
 * Returns whatever `run` returned, plus the app handle for teardown.
 */
export function mount(cache, run, pluginOptions) {
  const container = document.createElement('div');
  document.body.appendChild(container);

  let ctx;
  let alive = true;
  const app = createApp({
    setup() {
      ctx = run();
      return () => h('i', 'probe');
    },
  });
  app.use(createBlazePlugin(cache, pluginOptions));
  app.mount(container);

  return {
    app,
    container,
    /** What the component's setup returned — the refs under test. */
    get ctx() {
      return ctx;
    },
    unmount() {
      if (!alive) return; // idempotent: a suite may tear down twice
      alive = false;
      app.unmount();
      container.remove();
    },
  };
}

/**
 * Mounts an app whose plugin source is **not** a ready-made cache (options or factory),
 * awaiting `plugin.ready` first — the async-creation path.
 */
export async function mountAsync(source, run) {
  const container = document.createElement('div');
  document.body.appendChild(container);

  const plugin = createBlazePlugin(source);
  let ctx;
  let alive = true;
  const app = createApp({
    setup() {
      ctx = run();
      return () => h('i', 'probe');
    },
  });
  app.use(plugin);
  await plugin.ready;
  app.mount(container);

  return {
    app,
    container,
    plugin,
    /** What the component's setup returned — the refs under test. */
    get ctx() {
      return ctx;
    },
    unmount() {
      if (!alive) return;
      alive = false;
      app.unmount();
      container.remove();
    },
  };
}

/**
 * Mounts like {@link mount} but with `app.config.errorHandler` installed: a failure
 * inside `setup` (a composable throwing) lands in `errors` instead of escaping the
 * mount, so a test can assert *which* error a bad configuration produced. `ctx` stays
 * `undefined` when setup aborted.
 *
 * Pass `plugin: false` to mount with no `createBlazePlugin` at all — the "composable
 * outside its plugin" case.
 */
export function mountCapturing(run, { cache, pluginOptions, plugin = true, pluginInstance } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);

  const errors = [];
  let ctx;
  let alive = true;
  const app = createApp({
    setup() {
      // A composable's failure is the subject under test: record it, then render anyway
      // (an aborted setup would leave the component without a render function and Vue
      // would warn about that instead of showing us the real error).
      try {
        ctx = run();
      } catch (error) {
        errors.push(error);
      }
      return () => h('i', 'probe');
    },
  });
  // Catches anything that escapes later phases (render, lifecycle) too.
  app.config.errorHandler = (error) => {
    errors.push(error);
  };
  if (pluginInstance !== undefined) app.use(pluginInstance);
  else if (plugin && cache !== undefined) app.use(createBlazePlugin(cache, pluginOptions));
  app.mount(container);

  return {
    app,
    container,
    errors,
    get ctx() {
      return ctx;
    },
    unmount() {
      if (!alive) return;
      alive = false;
      app.unmount();
      container.remove();
    },
  };
}

/**
 * Runs `run` with `console.error` captured instead of printed, returning everything it
 * saw — for asserting a failure was reported through the plugin's `onError` fallback
 * (or an unexpected one) without spamming the test log.
 */
export async function captureConsoleErrors(run) {
  const original = console.error;
  const captured = [];
  console.error = (...args) => {
    captured.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
  };
  try {
    await run(captured);
  } finally {
    console.error = original;
  }
  return captured;
}

/** The same capture for `console.warn` — `disposeOnScopeEnd` warns outside a scope. */
export async function captureConsoleWarnings(run) {
  const original = console.warn;
  const captured = [];
  console.warn = (...args) => {
    captured.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
  };
  try {
    await run(captured);
  } finally {
    console.warn = original;
  }
  return captured;
}
