/**
 * Runs WITHOUT `--conditions=browser` on purpose — the one condition
 * `../solid.test.mjs` cannot create from inside itself, since its own runner passes
 * the flag. Node's default conditions resolve `solid-js/web` to the server build,
 * `isServer` is `true`, and the guard must fire on the first call into the binding,
 * before a subscription, a signal or a cache read can happen.
 */
import { useBlaze } from '../../dist/index.js';

useBlaze();
