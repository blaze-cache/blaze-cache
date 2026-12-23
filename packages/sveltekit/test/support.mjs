/**
 * Shared fixtures for `@blaze-cache/sveltekit`'s tests.
 *
 * Two environments meet in this file, because the package's whole job is the split:
 *
 * * a **happy-dom window** (registered before anything imports `svelte`), so the browser
 *   branch of `setBlazeKitContext` and a real client mount can run under `node:test`;
 * * the **real wasm cache** for the browser branch — a stub would let a missed restore
 *   or a broken context hand-off pass unnoticed.
 *
 * The server branch needs no environment at all: `browser: false` is an explicit
 * parameter (the package never sniffs globals), which is what makes the SSR side
 * testable in plain Node.
 *
 * Everything version-sensitive goes through `VERSION` from `svelte/compiler` — the
 * workspace installs Svelte 5, and this package (peer `svelte: ^5.0.0`) only supports
 * that line.
 */
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);

import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { createCache } from '@blaze-cache/core';
import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';

// Svelte loads only after the window exists (dynamic imports, top-level await).
const svelteApi = await import('svelte');
const { compile, VERSION } = await import('svelte/compiler');

/** The installed Svelte version string — what every compatibility branch keys off. */
export { VERSION };

const wasmBytes = await readFile(
  new URL('../../core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url),
);

/** The wasm bytes themselves — for tests that drive `createBlazeKitCache` directly. */
export { wasmBytes };

/** What `multiplexerStats` reports for a cache nothing is subscribed to. */
export const EMPTY_STATS = { views: 0, asyncKeys: 0, watchedTags: 0, attached: false };

/**
 * A real cache over the real wasm module, with persistence off (no IndexedDB in Node) —
 * the browser-branch fixture.
 */
export const makeCache = (options = {}) =>
  createCache({ wasm: wasmBytes, persistence: false, ...options });

/** Lets queued microtasks (zero-delay timers) run — the coalescing window. */
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh array each call, so identity comparisons are meaningful. */
export const todos = () => [
  { id: 1, text: 'one' },
  { id: 2, text: 'two' },
];

/**
 * The `load` snapshot an app's `+layout.server.ts` would produce: two tagged records,
 * exactly the shape `makeSnapshotFromRecords` outputs (the real bridge, not a lookalike).
 */
export const makeSnapshot = (extra = []) =>
  makeSnapshotFromRecords(
    [
      { key: 'sveltekit:todos', value: todos(), tags: ['framework', 'sveltekit'] },
      { key: 'sveltekit:notice', value: 'hello from the server', tags: ['framework'] },
      ...extra,
    ],
    { capturedAt: Date.now() },
  );

// ------------------------------------------------------------------- mounting

/**
 * The layout probe both sides of the boundary compile: the exact call a
 * `+layout.svelte` makes (`setBlazeKitContext` with the environment switch) plus one
 * `blazeStore` read. One source, two compiler targets — nothing but the environment
 * differs between the server's `render()` and the client's `mount`.
 */
export const LAYOUT_PROBE = `<script>
  import { blazeStore } from '@blaze-cache/svelte';
  import { setBlazeKitContext } from '@blaze-cache/sveltekit';

  export let browser;
  export let cache;
  export let snapshot;
  export let key;
  export let box;

  const blaze = setBlazeKitContext({ browser, cache, snapshot });
  box.blaze = blaze;
  const store = blazeStore(key);
</script>
<list>{($store ?? []).map((todo) => todo.text).join('|')}</list>`;

const compiledDir = new URL('./.compiled/', import.meta.url);

/**
 * Warnings these fixtures raise **on purpose**: the probes are legacy (`export let`) so
 * one component source runs through both the SSR `render()` path and the client `mount`
 * path without runes-mode differences — legacy is the shape Svelte's own SSR examples
 * use, and `setBlazeKitContext` must run identically in both.
 */
const INTENTIONAL_WARNINGS = new Set(['legacy_mode_deprecated']);

/**
 * Compiles a `.svelte` source to ESM under `test/.compiled/` and imports its default
 * export. The output sits inside the package, so the bare specifiers the source uses
 * (`@blaze-cache/sveltekit`, `@blaze-cache/svelte`, `svelte`) resolve exactly as they
 * would for a consumer — through the packages' own `exports` maps.
 *
 * `generate` picks the compiler target: `'client'` (the default, for `mount`) or
 * `'server'` (for `render()` from `svelte/server`) — the SSR parity test compiles the
 * *same* source twice, once per side of the boundary.
 */
export async function compileView(name, source, { generate = 'client' } = {}) {
  await mkdir(compiledDir, { recursive: true });
  const { js, warnings } = compile(source, { filename: `${name}.svelte`, generate });
  for (const warning of warnings) {
    if (!INTENTIONAL_WARNINGS.has(warning.code)) {
      console.warn(`[sveltekit test] ${name}: ${warning.message}`);
    }
  }
  const file = new URL(`${name}.${generate}.js`, compiledDir);
  await writeFile(file, js.code);
  return (await import(file.href)).default;
}

/**
 * Mounts a compiled component on a fresh DOM root (Svelte 5 `mount`), and returns the
 * root's text for parity comparisons plus an idempotent `unmount`.
 */
export function mountView(Component, props = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);

  let alive = true;
  const app = svelteApi.mount(Component, { target, props });

  return {
    target,
    text: () => target.textContent ?? '',
    async unmount() {
      if (!alive) return;
      alive = false;
      await svelteApi.unmount(app);
      target.remove();
    },
  };
}
