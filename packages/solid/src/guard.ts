/**
 * The client-only contract, enforced before anything else in this package runs.
 *
 * `isServer` comes from `solid-js/web`, which resolves per export condition: the browser
 * build exports `false`, the Node/server build `true`. A client build (Vite, esbuild,
 * Rollup — any resolver that honours the `browser` condition) therefore never trips this,
 * and a server render always does — before a single subscription, signal or cache read
 * happens.
 *
 * @packageDocumentation
 */

import { isServer } from 'solid-js/web';

/**
 * Throws when `isServer` is true; a no-op in the browser.
 *
 * Every public entry point calls this first, so the failure names the call that reached
 * the server rather than a stack that ends somewhere inside wasm — and it fires before
 * the binding has installed a listener, which is what keeps a rejected server render
 * from leaving the drop log switched on.
 *
 * @param api - the entry point's name, quoted into the message.
 * @throws always, and only during a server render.
 */
export function assertClient(api: string): void {
  if (!isServer) return;
  throw new Error(
    `[blaze-cache] ${api}() is client-only — @blaze-cache/solid refuses to run during a ` +
      'server render (isServer from solid-js/web). This binding has no server half: the ' +
      'cache is created in the browser and handed down through <BlazeProvider>, so a ' +
      'server render with it is not supported (SolidStart is a 0.7.0 target). Keep these ' +
      'calls inside the client pass, or keep them out of the server render.',
  );
}
