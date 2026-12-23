/**
 * SvelteKit's client hooks — the roadmap's home for cache initialisation:
 * "hooks.client.ts initialises the cache only when browser is true".
 *
 * The import below runs `$lib/blaze`'s top-level await as part of the client bootstrap.
 * That module's own gate is `$app/environment`'s `browser`: on the server the same
 * evaluation resolves `cache` to `undefined` without ever reaching core's wasm-backed
 * root, which is what the example's `scripts/check-server-bundle.mjs` asserts against
 * the built server output.
 */
import '$lib/blaze'
