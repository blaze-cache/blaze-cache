import { browser } from '$app/environment'
import { createBlazeKitCache } from '@blaze-cache/sveltekit'

/**
 * The app's one cache — created at module scope, in the browser only.
 *
 * Top-level await: every importer waits for it, so the cache exists before the root
 * layout initialises — no async window for hydration to race (hooks.client.ts pulls
 * this module into the client bootstrap, and `+layout.svelte` imports it either way,
 * where ESM guarantees the await completes before the component module runs).
 *
 * On the server `browser` is false and the ternary never calls `createBlazeKitCache`,
 * so this module's evaluation loads no wasm and touches no IndexedDB — the dynamic
 * `import('@blaze-cache/core')` inside the package stays an unexecuted line.
 *
 * Persistence is off to keep the parity story exact: the only data the client holds is
 * what the server bridged. Swap `false` for `{ namespace: 'blaze-sveltekit' }` to
 * write-through to IndexedDB.
 */
export const cache = browser
  ? await createBlazeKitCache({ browser, persistence: false })
  : undefined
