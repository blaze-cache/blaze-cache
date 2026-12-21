/**
 * Vue bindings for Blaze Cache — a plugin that injects the cache, and composables over
 * the shared subscription multiplexer from `@blaze-cache/integration-core`. Any number of
 * components, plugins and other frameworks on the same page still hold exactly one
 * wildcard listener per cache, and the last scope to dispose removes it.
 *
 * Every reactive read is a **`shallowRef` holding the cache's live reference**: no deep
 * cloning, no deep proxying on the read path. The trade-off is Vue's own — in-place
 * mutation of a cached object does not notify; replace the value or call `trigger()`.
 *
 * | Export | What it is |
 * | --- | --- |
 * | `createBlazePlugin(cacheOrOptions)` | the plugin: `app.use(...)`, plus `ready` to await before mount |
 * | `useBlaze()` | the injected cache |
 * | `useBlazeValue(key)` | the live value at `key`, as a `shallowRef` |
 * | `useBlazeQuery(filter)` | a live paged query: `items`/`nextCursor`/`loadMore`/`refresh` |
 * | `useBlazeTag(tag)` | the live key list under a tag |
 * | `trigger(ref)` | the escape hatch for in-place mutation |
 *
 * @packageDocumentation
 */

export { BLAZE_INJECTION_KEY, createBlazePlugin, useBlaze, useBlazeContext } from './plugin.js';
export type {
  BlazeContext,
  BlazeErrorHandler,
  BlazeErrorSource,
  BlazeInjection,
  BlazePlugin,
  BlazePluginOptions,
} from './plugin.js';
export { trigger, useBlazeValue } from './value.js';
export type { UseBlazeValueOptions } from './value.js';
export { useBlazeQuery } from './query.js';
export type { BlazeQueryState, UseBlazeQueryOptions } from './query.js';
export { useBlazeTag } from './tag.js';
export type { UseBlazeTagOptions } from './tag.js';
