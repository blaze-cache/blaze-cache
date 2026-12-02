/**
 * Concrete {@link DevtoolsTransport} implementations.
 *
 * `createInPageTransport()` is the default: same-document delivery for consumers that
 * live in the page that owns the cache. `PostMessageTransport` is a typed, `postMessage`-shaped
 * stub for a future browser extension peer — deliberately not wired into any UI yet, so
 * swapping the store or panel onto it later changes nothing above the seam.
 *
 * Both apply {@link isSupportedEnvelope} at every boundary: a `protocol: 2` envelope
 * from a newer build (or an unknown kind) is dropped, never thrown — a mismatched peer
 * degrades to silence instead of a crash.
 */
import { isSupportedEnvelope } from './protocol.js';
import type { DevtoolsEnvelope, DevtoolsTransport } from './protocol.js';

type EnvelopeHandler = (envelope: DevtoolsEnvelope) => void;

/** Calls each live handler; one throwing consumer must not break the others. */
function deliver(handlers: ReadonlySet<EnvelopeHandler>, envelope: DevtoolsEnvelope): void {
  for (const handler of [...handlers]) {
    if (!handlers.has(handler)) continue;
    try {
      handler(envelope);
    } catch {
      // A UI consumer must never break the sender's path.
    }
  }
}

/** The default transport: synchronous, same-document delivery. No channels, no timers. */
export function createInPageTransport(): DevtoolsTransport {
  const handlers = new Set<EnvelopeHandler>();
  let closed = false;
  return {
    post(envelope) {
      // The receive boundary of an in-page hop: only what this build understands
      // reaches a handler, so posting a future protocol never throws here.
      if (closed || !isSupportedEnvelope(envelope)) return;
      deliver(handlers, envelope);
    },
    on(handler) {
      if (closed) return () => {};
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    close() {
      closed = true;
      handlers.clear();
    },
  };
}

/** The two `postMessage` primitives {@link PostMessageTransport} needs. */
export interface PostMessageTransportOptions {
  /** Outbound sink — `window.postMessage`, `port.postMessage`, an extension port. */
  post: (message: unknown) => void;
  /** Inbound source; returns the unsubscribe that detaches the listener. */
  subscribe: (handler: (message: unknown) => void) => () => void;
}

/**
 * A `postMessage`-shaped transport for a peer outside the page (browser extension,
 * worker). Typed and unit-tested, not wired into any UI: the store and panel keep
 * speaking {@link DevtoolsTransport}, so the medium is swappable without touching them.
 */
export class PostMessageTransport implements DevtoolsTransport {
  readonly #post: (message: unknown) => void;
  readonly #unsubscribe: () => void;
  readonly #handlers = new Set<EnvelopeHandler>();
  #closed = false;

  constructor(options: PostMessageTransportOptions) {
    this.#post = options.post;
    this.#unsubscribe = options.subscribe((message) => {
      // Inbound boundary: an envelope this build cannot interpret never reaches a
      // handler, so a newer peer's `protocol: 2` traffic is simply invisible.
      if (this.#closed || !isSupportedEnvelope(message)) return;
      deliver(this.#handlers, message);
    });
  }

  post(envelope: DevtoolsEnvelope): void {
    if (this.#closed || !isSupportedEnvelope(envelope)) return;
    this.#post(envelope);
  }

  on(handler: EnvelopeHandler): () => void {
    if (this.#closed) return () => {};
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    this.#handlers.clear();
  }
}
