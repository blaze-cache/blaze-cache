/**
 * Shared fixtures for `@blaze-cache/svelte`'s tests.
 *
 * The suite runs in `node:test` under a happy-dom window — Svelte's client runtime
 * mounts through a real DOM — and against the **real** wasm cache, exactly like
 * integration-core's suites: a stub would let a missed event or a leaked subscription
 * pass unnoticed, and this package is nothing *but* subscriptions.
 *
 * `GlobalRegistrator.register()` runs in this module's body, and every test file must
 * import this module **before** anything that pulls in `svelte` (ESM evaluates a file's
 * dependencies in source order, so this registration completes first). Svelte's own
 * module scope happens to be DOM-free — its internals initialise lazily on first
 * render — but the compiled components under `test/.compiled/` are imported lazily
 * through `compileView()`, after the window exists: order, not assumption.
 *
 * Everything version-sensitive goes through `VERSION`: the workspace installs Svelte 5,
 * the `svelte-4` CI leg re-pins `svelte@^4.2.0` in this workspace, and one `test`
 * script has to pass on both.
 */
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);

import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { createCache } from '@blaze-cache/core';

// Svelte loads only after the window exists (dynamic imports, top-level await).
const svelteApi = await import('svelte');
// `VERSION` comes from the compiler, not the runtime: svelte 5's browser entry does not
// re-export it (the runtime entry differs per condition), while the compiler's export is
// stable across 4 and 5 — and it is the same package version either way.
const { compile, VERSION } = await import('svelte/compiler');

/** The installed Svelte version string — what every compatibility branch keys off. */
export { VERSION };
/** Svelte 5 (`mount`/`unmount`, runes); Svelte 4 constructs components directly. */
export const isSvelte5 = Number(VERSION.split('.')[0]) >= 5;
/** `mount()` exists on 5 only; the 4.x path is `new Component()` + `$destroy()`. */
export const hasMount = typeof svelteApi.mount === 'function';
/**
 * Whether this install can ship the runes module at all: `createSubscriber` arrived in
 * Svelte 5.7, and `svelte/reactivity` does not exist on Svelte 4 (import throws).
 */
export const runesAvailable = await (async () => {
  try {
    const mod = await import('svelte/reactivity');
    return typeof mod.createSubscriber === 'function';
  } catch {
    return false;
  }
})();

// ------------------------------------------------------------------- fixtures

const wasmBytes = await readFile(
  new URL('../../core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url),
);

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

const compiledDir = new URL('./.compiled/', import.meta.url);

/**
 * Warnings these fixtures raise **on purpose**, by code:
 *
 * - `legacy_mode_deprecated` — the compat probes are legacy (`export let` + `$:`)
 *   because Svelte 4 has no `$props()`: legacy is the only component shape that runs on
 *   both majors, which is the entire point of the store path.
 * - `state_referenced_locally` — the runes probes read `cache`/`key`/`seed` at
 *   initialisation, where they must be read: `setBlazeContext` only works during init,
 *   the key never changes per mount, and `seed` is fixed for the hazard control's
 *   lifetime. Re-running any of them on a prop change would be the bug.
 */
const INTENTIONAL_WARNINGS = new Set(['legacy_mode_deprecated', 'state_referenced_locally']);

/**
 * Compiles a `.svelte` source to ESM under `test/.compiled/` and imports its default
 * export. The output always sits inside the package, so the bare specifiers the source
 * uses (`@blaze-cache/svelte`, `svelte`) resolve exactly as they would for a consumer —
 * the package's own name through its `exports` map.
 *
 * `generate` is left to each compiler's default (`dom` on 4, `client` on 5) — the two
 * majors name the same intent differently, and passing either explicitly fails on the
 * other.
 */
export async function compileView(name, source) {
  await mkdir(compiledDir, { recursive: true });
  const { js, warnings } = compile(source, { filename: `${name}.svelte` });
  for (const warning of warnings) {
    if (!INTENTIONAL_WARNINGS.has(warning.code)) {
      console.warn(`[svelte test] ${name}: ${warning.message}`);
    }
  }
  const file = new URL(`${name}.js`, compiledDir);
  await writeFile(file, js.code);
  return (await import(file.href)).default;
}

/**
 * Mounts a compiled component on a fresh DOM root, version-adaptively: `mount()` on
 * Svelte 5, `new Component({ target, props })` on Svelte 4 (whose `$destroy()` is the
 * counterpart of `unmount`). `unmount()` is idempotent and async on 5.
 */
export function mountView(Component, props = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);

  let alive = true;
  const app = hasMount
    ? svelteApi.mount(Component, { target, props })
    : new Component({ target, props });

  return {
    target,
    async unmount() {
      if (!alive) return;
      alive = false;
      if (hasMount) await svelteApi.unmount(app);
      else app.$destroy();
      target.remove();
    },
  };
}
