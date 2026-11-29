/**
 * Panel-driven actions over an observed cache (0.5.0-beta.2).
 *
 * Every action is a thin, validating wrapper around the cache's **own** method — the same
 * internal path a local mutation takes. That is the whole point: 0.4.0's multi-tab sync
 * broadcasts it with this tab's `clientId`, so a panel edit looks to every peer exactly
 * like an edit made by the application. Nothing here reimplements cache semantics and
 * nothing bypasses the event bus.
 *
 * The module never touches a cache until an action is called, so importing it (or
 * holding an action bundle) costs nothing — the zero-cost guarantee of beta.1 holds.
 */
import type { SetOptions, TouchOptions } from '@blaze-cache/core';
import { isRedactedKey } from '@blaze-cache/core/shared';

import { summarize } from './summarizer.js';
import type { ValueSummary } from './summarizer.js';
import type {
  DevtoolsCacheLike,
  DevtoolsMutableCacheLike,
  DevtoolsPersistenceLike,
  DevtoolsValueMode,
} from './types.js';

/** How {@link DevtoolsActions.set} reads the text a panel hands it. */
export type ActionValueParse = 'auto' | 'json' | 'text';

/** {@link DevtoolsActions.set} options: a parse mode plus the cache's own {@link SetOptions}. */
export interface ActionSetOptions extends SetOptions {
  /**
   * Default `'auto'` — a complete JSON document is parsed as JSON, anything else is stored
   * as the raw text. `'json'` stores `JSON.parse` output and **throws** on invalid JSON
   * rather than silently writing the broken text; `'text'` never parses.
   */
  parse?: ActionValueParse;
}

/** Options for {@link DevtoolsActions.summary}. */
export interface ActionSummaryOptions {
  /** Defaults to the patterns the snapshot uses (`REDACT_KEY_PATTERNS` via `summarize`). */
  redactKeys?: readonly RegExp[];
  /** Default `'summary'`. `'full'` is the explicit opt-in the panel's value editor uses. */
  valueMode?: DevtoolsValueMode;
}

/**
 * The 12 actions a panel can perform, as a plain object with no UI attached.
 *
 * Reads never move the cache's counters (`get` is `peek` semantics), persistence actions
 * reject with a clear error when the cache was created without persistence, and every
 * mutation returns what the underlying cache method returned so a UI can report the
 * outcome ("removed 12 entries") without re-reading the cache.
 */
export interface DevtoolsActions {
  /**
   * The value stored under `key` — the **live by-reference** one, exactly what `peek()`
   * hands back, or `undefined` when absent. Never recorded as a hit.
   *
   * This is the headless API: do not render it. {@link DevtoolsActions.summary} is the
   * path a UI takes; it clones-or-describes and redacts first.
   */
  get(key: string): unknown;
  /** Alias of {@link DevtoolsActions.get} — the name the panel's read is documented under. */
  peek(key: string): unknown;
  /** A safe, bounded, redaction-aware rendering of {@link DevtoolsActions.get}. */
  summary(key: string, options?: ActionSummaryOptions): ValueSummary;
  /** Stores text as parsed by {@link ActionSetOptions.parse}. Forwards TTL and tags. */
  set(key: string, value: string, options?: ActionSetOptions): void;
  /** Removes one key; `false` when it was absent or already expired. */
  delete(key: string): boolean;
  /** Empties the cache (memory only — pair with `persistence.clear()` for storage). */
  clear(): void;
  /** Removes every entry carrying any of `tags`; returns the keys that were removed. */
  invalidateTags(...tags: string[]): string[];
  /** Drops every expired entry; returns the keys that were removed. */
  prune(): string[];
  /** Refreshes recency and optionally the TTL of one key; `false` when it is gone. */
  touch(key: string, options?: TouchOptions): boolean;
  /** Zeroes the cumulative counters without touching entries. */
  resetStats(): void;
  /** Writes queued changes to storage now. Rejects when persistence is not attached. */
  flush(): Promise<void>;
  /** Re-reads stored records into memory (merge, not replace). Rejects without persistence. */
  hydrate(): Promise<void>;
  /** Rotates the persistence generation (logout/login). Rejects without persistence. */
  rotate(generation: string): Promise<void>;
}

/**
 * Parses the text a panel sends to {@link DevtoolsActions.set}.
 *
 * `auto` prefers JSON because the panel's editor is JSON-shaped by default, but plain text
 * is the overwhelmingly common "I typed a word" case, so a failed parse falls back to the
 * input rather than failing the write.
 */
export function parseActionValue(text: string, mode: ActionValueParse = 'auto'): unknown {
  if (typeof text !== 'string') {
    throw new TypeError('[blaze-cache/devtools] set() takes a string value.');
  }
  if (mode === 'text') return text;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (mode === 'json') {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[blaze-cache/devtools] set(): value is not valid JSON — ${detail}. ` +
          `Choose parse "text" (or "auto") to store it verbatim as a string.`,
      );
    }
    return text;
  }
}

/**
 * Narrows the structural surface to something mutable, once, at creation time.
 *
 * Failing here rather than inside `set()` means a read-only double (the shape a snapshot
 * consumer needs) produces one clear error when the actions are built, not a confusing
 * `cache.set is not a function` halfway through a panel interaction.
 */
function assertMutable(cache: DevtoolsCacheLike): asserts cache is DevtoolsMutableCacheLike {
  const candidate = cache as Partial<DevtoolsMutableCacheLike>;
  if (
    typeof candidate.set !== 'function' ||
    typeof candidate.delete !== 'function' ||
    typeof candidate.clear !== 'function'
  ) {
    throw new TypeError(
      '[blaze-cache/devtools] actions need a mutable cache with set(), delete() and clear().',
    );
  }
}

/**
 * Resolves the persistence control, or fails with a message a panel can show directly.
 *
 * An async method, so callers see a rejected promise rather than a synchronous throw —
 * a UI awaiting `flush()` should not have to wrap the call site in try/catch as well.
 */
async function requirePersistence(
  cache: DevtoolsCacheLike,
  action: string,
): Promise<DevtoolsPersistenceLike> {
  const persistence = cache.persistence as DevtoolsPersistenceLike | undefined;
  if (
    !persistence ||
    typeof persistence.flush !== 'function' ||
    typeof persistence.hydrate !== 'function'
  ) {
    throw new Error(
      `[blaze-cache/devtools] ${action}() is unavailable: this cache was created without persistence.`,
    );
  }
  if (persistence.enabled === false) {
    // The control object exists on every `BlazeCache`, so the honest signal is `enabled`.
    // Reporting success here would let a panel claim a flush that wrote nothing.
    throw new Error(
      `[blaze-cache/devtools] ${action}() is unavailable: persistence is disabled on this cache.`,
    );
  }
  return persistence;
}

/**
 * Builds the action bundle for one observed cache.
 *
 * Each call returns a fresh object bound to that cache; nothing is shared and nothing is
 * registered, so dropping the bundle releases the cache as surely as never making one.
 */
export function createActions(cache: DevtoolsCacheLike): DevtoolsActions {
  assertMutable(cache);
  const mutable = cache;

  const read = (key: string): unknown => {
    if (typeof cache.peek === 'function') return cache.peek(key);
    return cache.entry(key)?.value;
  };

  return {
    get: read,
    peek: read,

    summary(key, options = {}) {
      if (isRedactedKey(key, options.redactKeys)) return { kind: 'redacted' };
      try {
        return summarize(read(key), {
          valueMode: options.valueMode ?? 'summary',
          redactKeys: options.redactKeys,
        });
      } catch {
        // A hostile getter or a summarizer edge must not break the panel's read path.
        return { kind: 'unsupported' };
      }
    },

    set(key, value, options) {
      const { parse = 'auto', ...setOptions } = options ?? {};
      mutable.set(key, parseActionValue(value, parse), setOptions);
    },

    delete: (key) => mutable.delete(key),
    clear: () => mutable.clear(),
    invalidateTags: (...tags) => mutable.invalidateTags(...tags),
    prune: () => mutable.prune(),
    touch: (key, options) => mutable.touch(key, options),
    resetStats: () => mutable.resetStats(),

    async flush() {
      const persistence = await requirePersistence(cache, 'flush');
      await persistence.flush();
    },

    async hydrate() {
      const persistence = await requirePersistence(cache, 'hydrate');
      await persistence.hydrate();
    },

    async rotate(generation) {
      const persistence = await requirePersistence(cache, 'rotate');
      await persistence.rotate(generation);
    },
  };
}
