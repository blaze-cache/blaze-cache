/**
 * Svelte bindings for Blaze Cache — a context hand-off, `readable` stores over the
 * shared subscription multiplexer, and a paged query store. Any number of components and
 * other frameworks on the same page still hold exactly one wildcard listener per cache,
 * and the last component to unmount removes it.
 *
 * The main entry is **Svelte 4 and 5**: everything here is a `readable` or a context
 * call, with no runes and no `svelte/reactivity`, so a Svelte 4 app can consume every
 * export. The Svelte 5 runes path (`$state.raw` + `createSubscriber`) lives behind its
 * own subpath so importing this entry never drags it in:
 *
 * ```ts
 * import { blazeValue } from '@blaze-cache/svelte/runes'; // Svelte >= 5.7
 * ```
 *
 * | Export | What it is |
 * | --- | --- |
 * | `setBlazeContext(cache, options?)` | the root-component hand-off; returns the context |
 * | `getBlazeContext()` | the installed context (throws when missing) |
 * | `blazeStore(key, options?)` | the live value at `key` as a `readable` |
 * | `blazeQueryStore(filter, options?)` | a live paged query: `items`/`nextCursor`/`loadMore`/`refresh` |
 * | `BLAZE_CONTEXT_KEY` | the context key, for advanced wiring |
 *
 * @packageDocumentation
 */

export { BLAZE_CONTEXT_KEY, getBlazeContext, setBlazeContext } from './context.js';
export type {
  BlazeContext,
  BlazeErrorHandler,
  BlazeErrorSource,
  SetBlazeContextOptions,
} from './context.js';
export { blazeStore } from './value.js';
export type { BlazeStoreOptions } from './value.js';
export { blazeQueryStore } from './query.js';
export type { BlazeQueryState, BlazeQueryStoreOptions } from './query.js';
