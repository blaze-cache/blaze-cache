/** Registry and lifecycle for devtools attachments. */
import type { CacheEvent } from '@blaze-cache/core';
import { REDACT_KEY_PATTERNS, redactKey } from '@blaze-cache/core/shared';

import { EventFeed } from './feed.js';
import { createActions } from './actions.js';
import { makeId } from './protocol.js';
import { buildSnapshot, buildSnapshotAsync } from './snapshot.js';
import type { BuildSnapshotContext } from './snapshot.js';
import type { DevtoolsActions } from './actions.js';
import type {
  AttachOptions,
  DevtoolsCacheLike,
  DevtoolsEvent,
  DevtoolsHandle,
  DevtoolsSnapshot,
  IdleSnapshotControl,
  SnapshotOptions,
} from './types.js';

const registry = new Map<string, Handle>();
const cacheIds = new WeakMap<object, string>();
const globalListeners = new Set<(event: DevtoolsEvent) => void>();
/**
 * One action bundle per cache, so React-style consumers see a stable identity across
 * renders. Keyed weakly: a bundle closes over its cache, so caching it *on the handle*
 * would pin exactly what `#ref` exists to keep weak — the WeakMap's key is the only strong
 * reference and it disappears with the cache.
 */
const actionBundles = new WeakMap<DevtoolsCacheLike, DevtoolsActions>();

/** The default ring-buffer size — the same one `EventFeed` gets when `maxEvents` is omitted. */
const DEFAULT_MAX_EVENTS = 500;
/** The default value rendering — the same one `buildSnapshot` falls back to. */
const DEFAULT_VALUE_MODE = 'summary';

/**
 * Structural equality for pattern lists: two lists match when they describe the same
 * patterns, whatever `RegExp` objects carry them — `attach()` is called with freshly
 * written literals far more often than with one shared array.
 */
function samePatterns(a: readonly RegExp[], b: readonly RegExp[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (left === undefined || right === undefined) return false;
    if (left.source !== right.source || left.flags !== right.flags) return false;
  }
  return true;
}

/**
 * The effective redaction list for an attach: the frozen defaults **plus** any extras the
 * caller supplied. The deny-list is extend-only — `attach({ redactKeys })` can add
 * patterns but can never remove a built-in one (the threat model's §3 contract).
 */
function effectivePatterns(extra?: readonly RegExp[]): readonly RegExp[] {
  return extra === undefined || extra.length === 0
    ? REDACT_KEY_PATTERNS
    : [...REDACT_KEY_PATTERNS, ...extra];
}

function isCache(value: unknown): value is DevtoolsCacheLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as DevtoolsCacheLike).on === 'function' &&
    typeof (value as DevtoolsCacheLike).stats === 'function'
  );
}

class Handle implements DevtoolsHandle {
  readonly cacheId: string;
  readonly clientId: string;
  readonly label: string | undefined;
  readonly #ref: WeakRef<DevtoolsCacheLike>;
  readonly #feed: EventFeed;
  readonly #options: AttachOptions;
  /** Effective redaction list: frozen defaults plus the caller's extras (extend-only). */
  readonly #redactKeys: readonly RegExp[];
  readonly #listener: (event: CacheEvent) => void;
  /** The bus-provided unsub — held only when the cache exposes no `off()`. */
  #unsub: (() => void) | null;
  #active = true;

  constructor(cache: DevtoolsCacheLike, cacheId: string, options: AttachOptions) {
    this.cacheId = cacheId;
    this.clientId = makeId('client');
    this.label = options.label;
    this.#options = options;
    this.#redactKeys = effectivePatterns(options.redactKeys);
    this.#ref = new WeakRef(cache);
    this.#feed = new EventFeed(this.clientId, options.maxEvents ?? DEFAULT_MAX_EVENTS);
    // The only listener devtools ever registers. Its closure captures *this handle*, not
    // the cache, so the WeakRef remains weak.
    this.#listener = (event) => this.#deliver(event.type, 'key' in event ? event.key : undefined);
    // Detaching prefers `cache.off(listener)`. The unsub `on()` hands back closes over the
    // event bus, and the bus's onChange callback closes over the cache — storing that
    // closure here would make the registry pin a cache it has no business retaining (the
    // exact leak this replaced). Only a cache with no `off()` of its own (a structural
    // double) keeps the unsub, since it is that cache's only unsubscribe handle.
    const unsub = cache.on(this.#listener);
    this.#unsub = typeof cache.off === 'function' ? null : unsub;
  }

  get active(): boolean {
    return this.#active;
  }

  /**
   * `true` when `next` would change how this live handle behaves. Omitted fields mean
   * "keep whatever the handle has" (an empty re-attach stays idempotent), so only an
   * explicitly provided field that resolves differently than the live one counts —
   * defaults are resolved first so re-stating them is not a conflict.
   */
  conflictsWith(next: AttachOptions): boolean {
    const current = this.#options;
    if (next.label !== undefined && next.label !== current.label) return true;
    if (
      next.valueMode !== undefined &&
      next.valueMode !== (current.valueMode ?? DEFAULT_VALUE_MODE)
    ) {
      return true;
    }
    if (
      next.maxEvents !== undefined &&
      next.maxEvents !== (current.maxEvents ?? DEFAULT_MAX_EVENTS)
    ) {
      return true;
    }
    if (
      next.redactKeys !== undefined &&
      !samePatterns(effectivePatterns(next.redactKeys), this.#redactKeys)
    ) {
      return true;
    }
    return false;
  }

  #deliver(type: string, key?: string): void {
    // The feed is a UI surface: keys go through the same effective redaction list the
    // snapshots use, so a sensitive key reads `[redacted]` in the Events tab exactly as
    // it does in the entries table (threat model §2).
    const event = this.#feed.push(
      type,
      key === undefined ? undefined : redactKey(key, this.#redactKeys),
    );
    for (const listener of [...globalListeners]) {
      try {
        listener(event);
      } catch {
        // UI listeners are isolated from the host app's mutation path.
      }
    }
  }

  deref(): DevtoolsCacheLike | undefined {
    return this.#ref.deref();
  }

  /** The snapshot context both builders share — identity, redaction, value mode. */
  #context(): BuildSnapshotContext {
    return {
      cacheId: this.cacheId,
      clientId: this.clientId,
      label: this.label,
      redactKeys: this.#redactKeys,
      valueMode: this.#options.valueMode,
    };
  }

  snapshot(options?: SnapshotOptions): DevtoolsSnapshot {
    const cache = this.deref();
    if (!cache) throw new Error('[blaze-cache/devtools] the observed cache has been collected.');
    return buildSnapshot(cache, this.#context(), options);
  }

  async snapshotAsync(
    options?: SnapshotOptions,
    control: IdleSnapshotControl = {},
  ): Promise<DevtoolsSnapshot | null> {
    const cache = this.deref();
    if (!cache) throw new Error('[blaze-cache/devtools] the observed cache has been collected.');
    return buildSnapshotAsync(cache, this.#context(), options, control);
  }

  events(): readonly DevtoolsEvent[] {
    return this.#feed.events();
  }

  onEvent(listener: (event: DevtoolsEvent) => void): () => void {
    return this.#feed.onEvent(listener);
  }

  actions(): DevtoolsActions {
    const cache = this.deref();
    if (!cache) throw new Error('[blaze-cache/devtools] the observed cache has been collected.');
    let bundle = actionBundles.get(cache);
    if (bundle === undefined) {
      bundle = createActions(cache);
      actionBundles.set(cache, bundle);
    }
    return bundle;
  }

  detach(): void {
    if (!this.#active) return;
    this.#active = false;
    try {
      if (this.#unsub !== null) {
        this.#unsub();
      } else {
        // Identity-based removal: exactly this listener, wildcard set only. The cache may
        // already have been collected — then its bus died with it and there is nothing
        // left to unsubscribe from.
        this.#ref.deref()?.off?.(this.#listener);
      }
    } finally {
      this.#unsub = null;
      this.#feed.close();
      if (registry.get(this.cacheId) === this) registry.delete(this.cacheId);
    }
  }
}

/** Attaches devtools to one cache. Attaching twice to the same cache is idempotent. */
export function attach(cache: DevtoolsCacheLike, options: AttachOptions = {}): DevtoolsHandle {
  if (!isCache(cache)) {
    throw new TypeError('[blaze-cache/devtools] attach() needs a cache with on() and stats().');
  }
  let cacheId = cacheIds.get(cache);
  if (cacheId !== undefined) {
    const existing = registry.get(cacheId);
    if (existing?.deref() === cache && existing.active) {
      // Silent option-dropping on a live re-attach is a footgun: the second call's
      // label/modes would never take effect. Refuse loudly instead — detach first.
      if (existing.conflictsWith(options)) {
        throw new Error(
          '[blaze-cache/devtools] attach() called again with different options for a live handle — detach() first to change them.',
        );
      }
      return existing;
    }
  }
  cacheId = cacheId ?? makeId('cache');
  cacheIds.set(cache, cacheId);
  const handle = new Handle(cache, cacheId, options);
  registry.set(cacheId, handle);
  return handle;
}

/** Detaches a handle (or every handle attached to a cache object). Returns what was removed. */
export function detach(target: DevtoolsHandle | object): number {
  if (target instanceof Handle) {
    if (!target.active) return 0;
    target.detach();
    return 1;
  }
  let removed = 0;
  for (const handle of [...registry.values()]) {
    if (handle.deref() === target) {
      handle.detach();
      removed += 1;
    }
  }
  return removed;
}

/** Live attachments. Collected caches are pruned from the registry as a side effect. */
export function list(): Array<{ cacheId: string; clientId: string; label: string | undefined }> {
  for (const handle of [...registry.values()]) {
    if (!handle.deref()) handle.detach();
  }
  return [...registry.values()].map((handle) => ({
    cacheId: handle.cacheId,
    clientId: handle.clientId,
    label: handle.label,
  }));
}

/** Detaches everything. No timers or module-level work exist before this is called. */
export function dispose(): void {
  for (const handle of [...registry.values()]) handle.detach();
  registry.clear();
  globalListeners.clear();
}

/** Global event subscription, handy for a UI that wants one stream across all caches. */
export function onEvent(listener: (event: DevtoolsEvent) => void): () => void {
  globalListeners.add(listener);
  return () => {
    globalListeners.delete(listener);
  };
}
