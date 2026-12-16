/**
 * `@blaze-cache/integration-core` — the framework-free runtime every Blaze binding sits on.
 *
 * Two other entry points live beside this one and are deliberately **not** re-exported
 * here, because they are opt-in surfaces with different guarantees:
 *
 * * `@blaze-cache/integration-core/snapshot` — the server-safe snapshot bridge. Importable
 *   on a server: it has no runtime `@blaze-cache/core` import at all.
 * * `@blaze-cache/integration-core/testing` — the conformance harness, which pulls in the
 *   suite machinery a production bundle should never carry.
 *
 * What this barrel does give you:
 *
 * | Area | Exports |
 * | --- | --- |
 * | Identity | {@link INTEGRATION_CORE_VERSION}, {@link assertSingleInstance} — the dual-instance guard |
 * | Keys | {@link resolveKey}, {@link parseKey}, {@link makeStamp} — collision-free cache keys and write stamps |
 * | Tags | {@link makeTag}, {@link childTag}, {@link isUnderTag}, {@link purgeKind}, {@link purgeFramework} |
 * | Async | {@link BlazeAsyncState}, {@link reduceAsyncState}, {@link readAsyncState} — the shared pending/ready/error machine |
 * | Subscriptions | {@link subscribeValue}, {@link subscribeTag}, {@link subscribeQuery}, {@link subscribeAsyncValue}, {@link emitCacheEvent}, {@link multiplexerStats}, {@link instrumentCache} |
 *
 * Nothing here initialises wasm, touches IndexedDB or touches the DOM at module scope, and
 * every core import is type-only except the redaction patterns in `/snapshot`.
 *
 * @packageDocumentation
 */

export {
  INTEGRATION_CORE_VERSION,
  assertSingleInstance,
  integrationCoreRegistration,
} from './version.js';
export type { IntegrationCoreRegistration } from './version.js';

export { makeStamp, parseKey, resolveKey } from './keys.js';
export type { KeyPart, StampDefaults, WriteStamp } from './keys.js';

export {
  TAG_SEPARATOR,
  childTag,
  isUnderTag,
  makeTag,
  purgeFramework,
  purgeKind,
  tagsUnder,
} from './tags.js';

export {
  errorState,
  isBlazeAsyncState,
  pendingState,
  readAsyncState,
  readyState,
  reduceAsyncState,
  sameAsyncState,
} from './async.js';
export type { BlazeAsyncState } from './async.js';

export {
  emitCacheEvent,
  instrumentCache,
  multiplexerStats,
  queryFilterKey,
  readQueryState,
  subscribeAsyncValue,
  subscribeQuery,
  subscribeTag,
  subscribeValue,
} from './multiplexer.js';
export type {
  AsyncListener,
  AsyncSubscribeOptions,
  CacheListenerProbe,
  MultiplexerStats,
  QueryListener,
  QueryViewState,
  SubscribeOptions,
  TagListener,
  ValueListener,
  ViewErrorSource,
} from './multiplexer.js';
