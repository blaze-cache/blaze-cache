/**
 * The happy-dom environment for `@blaze-cache/vue`'s tests — a module of its own because
 * **import order is load-bearing here**: `@vue/runtime-dom` captures `document` at module
 * scope (`const doc = typeof document !== 'undefined' ? document : null`), so the window
 * must exist before `vue` is evaluated for the first time. `support.mjs` therefore
 * imports this file *first*, and test files import `support.mjs` before anything that
 * pulls in `vue`.
 */
import { Window } from 'happy-dom';

const window = new Window({ url: 'https://blaze-cache.test/' });

// Copy the window's own globals that Node does not already provide (Node's `Event`,
// `performance`, `setTimeout` & co. win: they are the ones `node:test` itself uses).
for (const key of Object.getOwnPropertyNames(window)) {
  if (key === 'window' || key === 'globalThis') continue;
  if (key in globalThis) continue;
  let value;
  try {
    value = window[key];
  } catch {
    continue;
  }
  if (value === undefined) continue;
  try {
    globalThis[key] = value;
  } catch {
    // Read-only global — nothing we need is one.
  }
}
globalThis.window = window;
globalThis.document = window.document;
