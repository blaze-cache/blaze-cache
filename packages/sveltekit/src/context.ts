/**
 * `setBlazeKitContext` — the one call a root `+layout.svelte` makes, doing both halves
 * of the SSR contract in the right environment:
 *
 * * **Browser:** installs the `createBlazeKitCache` cache into Svelte's context and
 *   stages the `load` snapshot beside it (insert-if-absent, so a hydration-time IndexedDB
 *   value or an app write is never clobbered). The first client pass therefore reads the
 *   exact values the server painted — `blazeStore` reads through `readThrough`, which
 *   consults the staged overlay while the live cache has no row yet.
 * * **Server:** installs a fresh {@link BlazeKitServerCache} built from the same
 *   snapshot — one per request, no module singleton, so two concurrent renders cannot
 *   see each other's records.
 *
 * The returned handle's `restore()` exists for **client-side navigations**: the layout
 * component outlives them, so its `data` changes without re-running initialisation —
 * wire it to a reactive statement (`$: blaze.restore(data.blaze)`).
 *
 * @packageDocumentation
 */

import type { BlazeCache } from '@blaze-cache/core';
import { restoreSnapshot } from '@blaze-cache/integration-core/snapshot';
import { setBlazeContext } from '@blaze-cache/svelte';

import { BlazeKitServerCache } from './server.js';

/** Options for {@link setBlazeKitContext}. */
export interface BlazeKitContextOptions<V = any> {
  /** `browser` from `$app/environment`. */
  browser: boolean;
  /**
   * The client cache from `createBlazeKitCache` — required when `browser` is `true`,
   * ignored on the server (which builds its own per-request cache instead).
   */
  cache?: BlazeCache<V> | undefined;
  /** This request's `load` snapshot: `makeSnapshotFromRecords`'s output, through `data`. */
  snapshot?: unknown;
}

/** What `setBlazeKitContext` installed, plus the navigation-time update hook. */
export interface BlazeKitContext<V = any> {
  /**
   * The cache the context now serves: the real one in the browser, a per-request
   * {@link BlazeKitServerCache} during SSR.
   */
  readonly cache: BlazeCache<V>;
  /**
   * Stages another snapshot — call it with fresh `data` on a client-side navigation.
   * Idempotent (insert-if-absent), so calling it with an unchanged snapshot is free.
   */
  restore(snapshot: unknown): void;
}

/**
 * Installs the Blaze context for a SvelteKit root layout, environment-appropriately.
 *
 * Must run during the layout's initialisation (Svelte's context API only works there),
 * before any descendant calls `blazeStore`/`blazeQueryStore`.
 *
 * @throws when `browser` is `true` and no `cache` was given — naming the fix
 *   (`createBlazeKitCache` in `hooks.client.ts`) at initialisation, not at first read.
 *
 * @example
 * ```svelte
 * <!-- src/routes/+layout.svelte -->
 * <script>
 *   import { browser } from '$app/environment';
 *   import { setBlazeKitContext } from '@blaze-cache/sveltekit';
 *   import { cache } from '$lib/blaze';
 *
 *   export let data;
 *   const blaze = setBlazeKitContext({ browser, cache, snapshot: data.blaze });
 *   $: blaze.restore(data.blaze); // a client-side navigation brings fresh records
 * </script>
 *
 * <slot />
 * ```
 */
export function setBlazeKitContext<V = any>(
  options: BlazeKitContextOptions<V>,
): BlazeKitContext<V> {
  const { browser, cache, snapshot } = options;

  if (browser) {
    if (cache === undefined || cache === null) {
      throw new Error(
        '[blaze-cache] setBlazeKitContext({ browser: true }) needs `cache` — create it once with createBlazeKitCache() in src/hooks.client.ts (or a $lib module it imports).',
      );
    }
    // The first staging: snapshot records land beside the live cache, so the very first
    // client read answers with what the server rendered.
    restoreSnapshot(cache, snapshot);
    setBlazeContext(cache);
    return {
      cache,
      restore: (next: unknown) => {
        restoreSnapshot(cache, next);
      },
    };
  }

  // One facade per call — a root layout initialises once per SSR render, so this is
  // per-request by construction: no shared state, no cross-request leakage.
  const server = new BlazeKitServerCache<V>(snapshot);
  setBlazeContext(server as unknown as BlazeCache<V>);
  return {
    cache: server as unknown as BlazeCache<V>,
    restore: (next: unknown) => {
      server.adopt(next);
    },
  };
}
