/**
 * The browser half of the SvelteKit wiring: create the real wasm cache exactly once,
 * only in the browser, from `src/hooks.client.ts`.
 *
 * @packageDocumentation
 */

import type { BlazeCache, BlazeCacheOptions } from '@blaze-cache/core';

/** Options for {@link createBlazeKitCache} — core's, plus the environment switch. */
export interface BlazeKitCacheOptions extends BlazeCacheOptions {
  /**
   * `browser` from `$app/environment`. The cache is created **only when `true`**; on the
   * server this resolves to `undefined` without ever reaching core's wasm-backed root.
   *
   * Passed explicitly rather than sniffed, because `$app/environment` is the
   * SvelteKit-native answer and a package cannot import `$app/*` for the app.
   */
  browser: boolean;
}

/**
 * Creates the client cache for a SvelteKit app — or returns `undefined` on the server.
 *
 * The single dynamic `import('@blaze-cache/core')` in this package is the whole point:
 * core's root drags in the wasm binary, so it must never be reached *statically*. A
 * server render evaluates this module (the root layout imports it) but never executes
 * the import line, and a bundler keeps it as a lazy chunk — which is what the example's
 * `scripts/check-server-bundle.mjs` asserts against the built server output.
 *
 * Call it once, at module scope, from `src/hooks.client.ts` (or a `$lib` module it
 * imports): top-level await there completes before SvelteKit starts the client, so the
 * cache exists before the first component initialises — no async window for hydration
 * to race.
 *
 * @example
 * ```ts
 * // src/lib/blaze.ts
 * import { browser } from '$app/environment';
 * import { createBlazeKitCache } from '@blaze-cache/sveltekit';
 *
 * export const cache = browser
 *   ? await createBlazeKitCache({ browser, persistence: { namespace: 'my-app' } })
 *   : undefined;
 * ```
 */
export async function createBlazeKitCache<V = any>(
  options: BlazeKitCacheOptions,
): Promise<BlazeCache<V> | undefined> {
  const { browser, ...cacheOptions } = options;
  if (!browser) return undefined;
  const { createCache } = await import('@blaze-cache/core');
  return createCache<V>(cacheOptions);
}
