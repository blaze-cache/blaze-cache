/**
 * Versioned wire protocol shared by every devtools transport (in-page today, a future
 * browser extension tomorrow, a dedicated cross-tab channel for aggregation). Unknown
 * versions and unknown kinds are ignored, never thrown — see {@link isSupportedEnvelope}.
 */
import type { MultiTabVersion } from '@blaze-cache/core';

/** Bump only when the envelope shape changes incompatibly. */
export const DEVTOOLS_PROTOCOL = 1 as const;

/**
 * The message directions. `snapshot`/`event`/`action` move between a panel and its page;
 * `hello`/`bye`/`tab-state` are the cross-tab aggregation lifecycle (0.5.0-beta.3).
 */
export type DevtoolsKind = 'snapshot' | 'event' | 'action' | 'hello' | 'bye' | 'tab-state';

let idCounter = 0;

/** One tab-level identity, generated once per loaded module. */
export const TAB_ID = makeId('tab');

/** Opaque, collision-resistant id with a readable prefix. */
export function makeId(prefix: string): string {
  idCounter += 1;
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}-${idCounter}`;
}

/** The envelope every devtools message uses. */
export interface DevtoolsEnvelope<P = unknown> {
  protocol: typeof DEVTOOLS_PROTOCOL;
  /** Tab the message originated in. */
  tabId: string;
  /** Cache-instance handle that produced it. */
  clientId: string;
  /** Stable id of the observed cache instance. */
  cacheId: string;
  /** `Date.now()` at creation. */
  ts: number;
  kind: DevtoolsKind;
  payload: P;
  /** Cross-tab only: the tab this message addresses. Absent = broadcast / in-page. */
  targetTab?: string;
  /**
   * Cross-tab only: the sender's HLC stamp. A receiving tab whose clock has advanced
   * past it drops the action as stale (see `HlcOrder` in `@blaze-cache/core`).
   */
  stamp?: MultiTabVersion;
}

/** Creates an envelope, stamping the current time and this tab's id. */
export function createEnvelope<P>(
  clientId: string,
  cacheId: string,
  kind: DevtoolsKind,
  payload: P,
  tabId = TAB_ID,
  ts = Date.now(),
): DevtoolsEnvelope<P> {
  return { protocol: DEVTOOLS_PROTOCOL, tabId, clientId, cacheId, ts, kind, payload };
}

/**
 * Structural check used at transport boundaries. Deliberately accepts any object with the
 * right fields so a newer build's extra properties do not trip it; version compatibility is
 * a separate, explicit check.
 */
export function isDevtoolsEnvelope(value: unknown): value is DevtoolsEnvelope {
  if (value === null || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return (
    typeof message.protocol === 'number' &&
    typeof message.tabId === 'string' &&
    typeof message.clientId === 'string' &&
    typeof message.cacheId === 'string' &&
    typeof message.ts === 'number' &&
    typeof message.kind === 'string' &&
    'payload' in message
  );
}

/** `true` only for messages this build can interpret; others degrade to "ignored". */
export function isSupportedEnvelope(value: unknown): value is DevtoolsEnvelope {
  if (!isDevtoolsEnvelope(value)) return false;
  return (
    value.protocol === DEVTOOLS_PROTOCOL &&
    (value.kind === 'snapshot' ||
      value.kind === 'event' ||
      value.kind === 'action' ||
      value.kind === 'hello' ||
      value.kind === 'bye' ||
      value.kind === 'tab-state')
  );
}

/**
 * How envelopes move between devtools peers. One implementation per medium — in-page
 * today (same document), `postMessage` for a future browser extension, a dedicated
 * `BroadcastChannel` for cross-tab aggregation. Everything above the transport speaks
 * {@link DevtoolsEnvelope}s only and never learns where they came from.
 */
export interface DevtoolsTransport {
  /**
   * Sends one envelope to the peer(s). An envelope this build cannot interpret is
   * never put on the wire — a transport only carries what it understands.
   */
  post(envelope: DevtoolsEnvelope): void;
  /** Subscribes to inbound envelopes; returns the unsubscribe function. */
  on(handler: (envelope: DevtoolsEnvelope) => void): () => void;
  /** Stops delivery: further `post`/`on` become no-ops. Idempotent. */
  close(): void;
}
