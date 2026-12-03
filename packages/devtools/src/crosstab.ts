/**
 * Cross-tab aggregation on a dedicated `BroadcastChannel`.
 *
 * One channel per namespace — `blaze-cache:devtools:${namespace}` — deliberately
 * separate from 0.4.0's sync channel (`blaze-cache:${namespace}\0${generation}`), so
 * devtools traffic can never be mistaken for a mutation and disposing devtools never
 * touches sync. Three lifecycle payload kinds ride it (`hello`, `bye`, `tab-state`)
 * alongside addressed `action` envelopes.
 *
 * No live value ever crosses this channel: `hello` carries cache identity only,
 * `tab-state` carries the bounded, redaction-aware summary the store already builds (the
 * store never attaches with `valueMode: 'full'`; scalar and string summary content up to
 * 200 chars is embedded by design — never a live reference or an unbounded payload), and
 * addressed actions carry keys, options and — for an explicit `set` — the value the user
 * asked to write. No raw cache value is ever relayed as telemetry.
 *
 * Ordering follows 0.4.0's HLC: every cross-tab action carries the sender's stamp, and
 * a receiver whose clock has advanced past it drops the action as stale instead of
 * creating a write that lands behind a newer one.
 */
import { HlcOrder } from '@blaze-cache/core';
import type { HlcStamp } from '@blaze-cache/core';

import { TAB_ID, createEnvelope, isDevtoolsEnvelope, isSupportedEnvelope } from './protocol.js';
import type { DevtoolsEnvelope } from './protocol.js';
import type { DevtoolsSnapshot } from './types.js';

/** The default remote-tab cap: a `hello` beyond it is counted, never queued. */
export const DEFAULT_MAX_TABS = 8;

/**
 * How far ahead of this tab's own clock an incoming stamp may claim to be. Real peers can
 * be a few seconds out of sync; nothing legitimate is minutes ahead. The bound exists so
 * one hostile `p: 8.64e15` (or `Infinity`) cannot pin the receiver's clock so far forward
 * that every future action reads as stale until reload.
 */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * A stamp must be a plausible HLC reading before it touches this tab's clock: the right
 * shape, finite numbers, and physical time inside the skew bound. Anything else is
 * dropped **without being observed** — a malformed stamp must not throw out of the
 * receive path, and a far-future one must not poison the high-water mark.
 */
function isSaneStamp(stamp: unknown): stamp is HlcStamp {
  if (stamp === null || typeof stamp !== 'object') return false;
  const { p, l, c, s } = stamp as Record<string, unknown>;
  return (
    typeof p === 'number' &&
    Number.isFinite(p) &&
    p >= 0 &&
    p <= Date.now() + MAX_CLOCK_SKEW_MS &&
    typeof l === 'number' &&
    Number.isFinite(l) &&
    typeof c === 'string' &&
    typeof s === 'number' &&
    Number.isFinite(s)
  );
}

/** The channel name cross-tab aggregation uses for one namespace. */
export function crossTabChannelName(namespace: string): string {
  return `blaze-cache:devtools:${namespace}`;
}

/**
 * The `BroadcastChannel` surface this module needs, structurally typed so tests (and a
 * future medium) can inject one. `onmessage` is assigned, never addEventListener.
 */
export interface CrossTabChannel {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close?(): void;
}

/** One cache a tab has attached. Metadata only — never a value. */
export interface CrossTabCacheRef {
  cacheId: string;
  clientId: string;
  label?: string;
}

/** A remote tab as this panel knows it: identity, attached caches, latest summary. */
export interface RemoteTab {
  tabId: string;
  caches: CrossTabCacheRef[];
  /** Latest `tab-state` summary; `null` until the tab's first refresh lands. */
  snapshot: DevtoolsSnapshot | null;
  /** `Date.now()` of the last message heard from the tab. */
  seenAt: number;
}

/** `hello` payload: what a panel has attached when it opens (or re-announces). */
export interface DevtoolsHelloPayload {
  caches: CrossTabCacheRef[];
}

/** `tab-state` payload: a bounded, value-free summary of one tab's selected cache. */
export interface DevtoolsTabStatePayload {
  snapshot: DevtoolsSnapshot;
}

/** One panel mutation travelling cross-tab, addressed or broadcast. */
export interface DevtoolsActionPayload {
  /** One of `DevtoolsActions`' mutating methods. */
  method: string;
  args: unknown[];
}

export interface CrossTabOptions {
  /** Shared with the caches; the channel is `blaze-cache:devtools:${namespace}`. */
  namespace: string;
  /** Remote tabs tracked at once. Default 8; a `hello` beyond it is never queued. */
  maxTabs?: number;
  /** Overrides this tab's id (tests). Default: the module-level `TAB_ID`. */
  tabId?: string;
  /** Injected channel (tests / future medium). Default: a real `BroadcastChannel`. */
  channel?: CrossTabChannel;
}

export interface CrossTabHandlers {
  /** The remote set or one tab's state changed; the store re-renders its tab list. */
  onTabs(tabs: readonly RemoteTab[], hiddenTabs: number): void;
  /** An action that survived the stale check and targets this tab (or broadcasts). */
  onAction(envelope: DevtoolsEnvelope<DevtoolsActionPayload>): void;
}

/** Validates the `hello` cache list; anything else degrades to "ignored". */
function readCaches(payload: unknown): CrossTabCacheRef[] | null {
  if (payload === null || typeof payload !== 'object') return null;
  const caches = (payload as { caches?: unknown }).caches;
  if (!Array.isArray(caches)) return null;
  const refs: CrossTabCacheRef[] = [];
  for (const entry of caches) {
    if (entry === null || typeof entry !== 'object') return null;
    const { cacheId, clientId, label } = entry as Record<string, unknown>;
    if (typeof cacheId !== 'string' || typeof clientId !== 'string') return null;
    refs.push(
      typeof label === 'string' && label !== ''
        ? { cacheId, clientId, label }
        : { cacheId, clientId },
    );
  }
  return refs;
}

/**
 * Validates the `tab-state` snapshot before the store ever derives rows or the panel
 * renders cards from it. A hostile or buggy same-origin peer can post any shape, and the
 * crash-prone structure — payload object, entry rows with string keys, tag arrays and a
 * numeric-or-null TTL — is checked here; anything else degrades to "dropped" instead of
 * a `TypeError` inside a `BroadcastChannel` handler or React render.
 */
function readSnapshot(payload: unknown): DevtoolsSnapshot | null {
  if (payload === null || typeof payload !== 'object') return null;
  const snapshot = (payload as { snapshot?: unknown }).snapshot;
  if (!isDevtoolsEnvelope(snapshot) || snapshot.kind !== 'snapshot') return null;
  const body: unknown = snapshot.payload;
  if (body === null || typeof body !== 'object') return null;
  if (!Array.isArray((body as { entries?: unknown }).entries)) return null;
  for (const row of (body as { entries: unknown[] }).entries) {
    if (row === null || typeof row !== 'object') return null;
    const { key, tags, ttlMs } = row as Record<string, unknown>;
    if (typeof key !== 'string') return null;
    if (!Array.isArray(tags)) return null;
    if (ttlMs !== null && typeof ttlMs !== 'number') return null;
  }
  return snapshot as DevtoolsSnapshot;
}

/** Validates an inbound action payload; anything else never reaches the store. */
function readAction(payload: unknown): DevtoolsActionPayload | null {
  if (payload === null || typeof payload !== 'object') return null;
  const { method, args } = payload as Record<string, unknown>;
  if (typeof method !== 'string' || !Array.isArray(args)) return null;
  return { method, args };
}

/**
 * The cross-tab half of devtools: who is out there, what their selected cache looks
 * like, and addressed panel actions. One instance per open panel; `close()` says `bye`
 * and goes silent. Every receive path filters through {@link isSupportedEnvelope} first,
 * so a newer peer's traffic degrades to silence instead of a throw.
 */
export class CrossTabNetwork {
  readonly tabId: string;
  readonly channelName: string;
  readonly #maxTabs: number;
  readonly #handlers: CrossTabHandlers;
  readonly #channel: CrossTabChannel | null;
  readonly #order = new HlcOrder();
  readonly #tabs = new Map<string, RemoteTab>();
  /** Ids heard beyond `maxTabs` — remembered only to keep the "N more tabs" note honest. */
  readonly #overflow = new Set<string>();
  #localCaches: CrossTabCacheRef[] = [];
  #seq = 0;
  #closed = false;
  #unbind: Array<() => void> = [];

  constructor(options: CrossTabOptions, handlers: CrossTabHandlers) {
    this.tabId = options.tabId ?? TAB_ID;
    this.channelName = crossTabChannelName(options.namespace);
    this.#maxTabs = options.maxTabs ?? DEFAULT_MAX_TABS;
    this.#handlers = handlers;

    const injected = options.channel;
    if (injected !== undefined) {
      this.#channel = injected;
    } else if (typeof BroadcastChannel !== 'undefined') {
      // The DOM types `onmessage` with the full `MessageEvent`; the structural seam only
      // needs `event.data`, so the one construction site narrows it with a cast.
      this.#channel = new BroadcastChannel(this.channelName) as unknown as CrossTabChannel;
    } else {
      this.#channel = null; // Worker / older browser: an inert, silent network.
    }
    if (this.#channel !== null) {
      this.#channel.onmessage = (event) => this.#receive(event.data);
    }
    this.#bindLifecycle();
  }

  /** Remote tabs, insertion order (newest state in place). */
  get tabs(): readonly RemoteTab[] {
    return [...this.#tabs.values()];
  }

  /** How many `hello`s were ignored because `maxTabs` was reached. */
  get hiddenTabs(): number {
    return this.#overflow.size;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Announces this tab's attached caches; an empty list means "I have nothing" = `bye`. */
  announce(caches: CrossTabCacheRef[]): void {
    if (this.#closed) return;
    this.#localCaches = caches;
    if (caches.length === 0) {
      this.#post(this.#envelope('bye', {}));
      return;
    }
    this.#post(this.#envelope('hello', { caches } satisfies DevtoolsHelloPayload));
  }

  /**
   * Broadcasts this tab's bounded summary on the refresh cadence. Observability must
   * never break the panel, so a non-cloneable payload degrades to silence here.
   */
  postState(snapshot: DevtoolsSnapshot, source: { clientId: string; cacheId: string }): void {
    if (this.#closed) return;
    try {
      this.#post(
        this.#envelope('tab-state', { snapshot } satisfies DevtoolsTabStatePayload, source),
      );
    } catch {
      // A structured-clone failure would only mute this tab's summary.
    }
  }

  /**
   * Sends one panel mutation to `targetTab` (`null` = broadcast to every panel).
   * Every cross-tab action is stamped; a clone failure propagates so the panel can
   * report that the mutation did not cross.
   */
  postAction(options: {
    method: string;
    args: unknown[];
    targetTab: string | null;
    clientId: string;
    cacheId: string;
  }): void {
    if (this.#closed) return;
    this.#seq += 1;
    const envelope: DevtoolsEnvelope<DevtoolsActionPayload> = {
      ...this.#envelope(
        'action',
        { method: options.method, args: options.args },
        { clientId: options.clientId, cacheId: options.cacheId },
      ),
      stamp: this.#order.tick(this.tabId, this.#seq),
      ...(options.targetTab === null ? {} : { targetTab: options.targetTab }),
    };
    this.#post(envelope);
  }

  /** Says `bye` and goes silent. Idempotent; tabs are cleared for the store to render. */
  close(): void {
    if (this.#closed) return;
    try {
      this.#post(this.#envelope('bye', {}));
    } catch {
      // Nothing on the wire is worth throwing during teardown.
    }
    this.#closed = true;
    for (const unbind of this.#unbind) unbind();
    this.#unbind = [];
    this.#channel?.close?.();
    this.#tabs.clear();
    this.#overflow.clear();
    this.#localCaches = [];
  }

  // ------------------------------------------------------------------ internals

  #envelope<P>(
    kind: DevtoolsEnvelope<P>['kind'],
    payload: P,
    source?: { clientId: string; cacheId: string },
  ): DevtoolsEnvelope<P> {
    return createEnvelope(
      source?.clientId ?? this.tabId,
      source?.cacheId ?? '',
      kind,
      payload,
      this.tabId,
    );
  }

  #post(envelope: DevtoolsEnvelope): void {
    this.#channel?.postMessage(envelope);
  }

  #emit(): void {
    this.#handlers.onTabs(this.tabs, this.#overflow.size);
  }

  #receive(data: unknown): void {
    if (this.#closed || !isSupportedEnvelope(data)) return;
    // An injected channel may loop back; a tab never hears itself.
    if (data.tabId === this.tabId) return;
    switch (data.kind) {
      case 'hello':
        this.#onHello(data);
        break;
      case 'bye':
        this.#onBye(data);
        break;
      case 'tab-state':
        this.#onState(data);
        break;
      case 'action':
        this.#onAction(data);
        break;
      default:
        break; // `snapshot`/`event` belong to other transports, never this channel.
    }
  }

  #onHello(envelope: DevtoolsEnvelope): void {
    const caches = readCaches(envelope.payload);
    if (caches === null) return;
    const known = this.#tabs.get(envelope.tabId);
    if (caches.length === 0) {
      // An empty hello means the tab detached everything — treat it as a goodbye.
      this.#onBye(envelope);
      return;
    }
    if (known !== undefined) {
      known.caches = caches;
      known.seenAt = Date.now();
      this.#emit();
      return;
    }
    if (this.#tabs.size < this.#maxTabs) {
      this.#tabs.set(envelope.tabId, {
        tabId: envelope.tabId,
        caches,
        snapshot: null,
        seenAt: Date.now(),
      });
      this.#emit();
      // Answer an unknown newcomer so it learns us too; it stops when it knows us.
      if (this.#localCaches.length > 0) {
        try {
          this.#post(this.#envelope('hello', { caches: this.#localCaches }));
        } catch {
          // Announce is observability — never let it break the receive path.
        }
      }
      return;
    }
    // Cap reached: remember only the id (never the payload) so `bye` can correct the note.
    if (!this.#overflow.has(envelope.tabId)) {
      this.#overflow.add(envelope.tabId);
      this.#emit();
    }
  }

  #onBye(envelope: DevtoolsEnvelope): void {
    const removedTab = this.#tabs.delete(envelope.tabId);
    const removedOverflow = this.#overflow.delete(envelope.tabId);
    if (removedTab || removedOverflow) this.#emit();
  }

  #onState(envelope: DevtoolsEnvelope): void {
    const tab = this.#tabs.get(envelope.tabId);
    if (tab === undefined) return; // Never queue state from a tab we do not track.
    const snapshot = readSnapshot(envelope.payload);
    if (snapshot === null) return;
    tab.snapshot = snapshot;
    tab.seenAt = Date.now();
    this.#emit();
  }

  #onAction(envelope: DevtoolsEnvelope): void {
    if (envelope.targetTab !== undefined && envelope.targetTab !== this.tabId) return;
    const action = readAction(envelope.payload);
    if (action === null) return;
    if (envelope.stamp === undefined) {
      // An addressed action must prove its ordering; an unstamped one cannot.
      if (envelope.targetTab !== undefined) return;
      this.#handlers.onAction(envelope as DevtoolsEnvelope<DevtoolsActionPayload>);
      return;
    }
    if (!isSaneStamp(envelope.stamp)) return; // Malformed or far-future: never observed.
    if (this.#order.stale(envelope.stamp)) return; // Behind this tab's clock: drop it.
    this.#order.observe(envelope.stamp);
    this.#handlers.onAction(envelope as DevtoolsEnvelope<DevtoolsActionPayload>);
  }

  #bindLifecycle(): void {
    if (typeof window === 'undefined') return;
    // A closed panel must not linger in other tabs' lists after the page goes away.
    const onPageHide = (): void => this.close();
    window.addEventListener('pagehide', onPageHide);
    this.#unbind.push(() => window.removeEventListener('pagehide', onPageHide));
  }
}
