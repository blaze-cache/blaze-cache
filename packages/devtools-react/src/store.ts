/**
 * A framework-free store behind both the hook and the panel.
 *
 * All of the interesting behaviour lives here rather than in React: attaching caches,
 * following the selected handle's feed, building bounded snapshots, reading paged disk
 * rows, and disposing cleanly. A `node:test` test can drive it with plain objects, which is
 * why the browser-style interaction suite can wait until Stage 3 instead of being faked
 * with a DOM shim today.
 */
import { attach as attachToCache } from '@blaze-cache/devtools';
import type {
  DevtoolsActions,
  DevtoolsCacheLike,
  DevtoolsEvent,
  DevtoolsHandle,
  DevtoolsPersistenceLike,
  DevtoolsScanPage,
  DevtoolsScanRow,
  DevtoolsSnapshot,
} from '@blaze-cache/devtools';

import { isDevtoolsEnabled } from './enabled.js';

/** One attached instance in the selector. `selected` is derived, never stored separately. */
export interface DevtoolsCacheInfo {
  cacheId: string;
  label?: string;
  size: number;
  capacity: number;
  selected: boolean;
}

/** The complete render state. Every change produces a fresh object for `useSyncExternalStore`. */
export interface DevtoolsStoreState {
  caches: DevtoolsCacheInfo[];
  selected: DevtoolsCacheInfo | null;
  snapshot: DevtoolsSnapshot | null;
  events: readonly DevtoolsEvent[];
  actions: DevtoolsActions | null;
  /** Metadata rows for the entry table — one page at a time, never the whole cache. */
  rows: DevtoolsScanRow[];
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
}

export interface DevtoolsStoreOptions {
  enabled?: boolean;
  label?: string;
  maxEvents?: number;
  maxEntries?: number;
  refreshMs?: number;
}

interface Attached {
  handle: DevtoolsHandle;
  cache: DevtoolsCacheLike;
  /** Feed subscription — held separately so a re-attach cannot double-subscribe. */
  unsub: () => void;
}

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_REFRESH_MS = 100;

const EMPTY_STATE: DevtoolsStoreState = {
  caches: [],
  selected: null,
  snapshot: null,
  events: [],
  actions: null,
  rows: [],
  nextCursor: null,
  loading: false,
  error: null,
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Approximate byte size of a bounded summary when the row came from a snapshot. */
function estimateBytes(summary: unknown): number {
  try {
    return JSON.stringify(summary)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** Reads a metric without letting a broken cache-like take the panel down. */
function metric(read: () => number): number {
  try {
    const value = read();
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

export class DevtoolsStore {
  #options: DevtoolsStoreOptions;
  readonly #entries = new Map<string, Attached>();
  readonly #listeners = new Set<() => void>();
  #state: DevtoolsStoreState = EMPTY_STATE;
  #selectedId: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Invalidates in-flight page reads after a selection change or disposal. */
  #generation = 0;
  #isDisposed = false;

  constructor(options: DevtoolsStoreOptions = {}) {
    this.#options = { ...options };
  }

  get disposed(): boolean {
    return this.#isDisposed;
  }

  /** Stable identities: `useSyncExternalStore` compares functions by reference. */
  getState = (): DevtoolsStoreState => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** The caches this store owns, used by the hook to diff a `caches` prop by identity. */
  cachedObjects(): DevtoolsCacheLike[] {
    return [...this.#entries.values()].map((entry) => entry.cache);
  }

  /** Updates options. Turning the panel off detaches everything, restoring zero listeners. */
  configure(next: DevtoolsStoreOptions): void {
    if (this.#isDisposed) return;
    this.#options = { ...this.#options, ...next };
    if (!this.#canAttach() && this.#entries.size > 0) {
      this.#removeAll();
      this.#emit(EMPTY_STATE);
    }
  }

  /** Attaches a cache and selects it if nothing is selected yet. Returns its cache id. */
  attach(cache: DevtoolsCacheLike, options: { label?: string } = {}): string {
    if (!this.#canAttach()) return '';
    try {
      const handle = attachToCache(cache, {
        ...(this.#options.label === undefined ? {} : { label: this.#options.label }),
        ...(options.label === undefined ? {} : { label: options.label }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      });
      if (!this.#entries.has(handle.cacheId)) {
        this.#entries.set(handle.cacheId, {
          handle,
          cache,
          unsub: handle.onEvent(() => this.#onEvent()),
        });
      }
      this.#selectedId ??= handle.cacheId;
      this.#emit(this.#information());
      void this.refresh();
      return handle.cacheId;
    } catch (error) {
      this.#emit({ error: describe(error) });
      return '';
    }
  }

  /** Detaches by cache id, cache object or handle. Returns how many were removed. */
  detach(target: string | DevtoolsCacheLike | DevtoolsHandle): number {
    const ids: string[] =
      typeof target === 'string'
        ? [target]
        : [...this.#entries.entries()]
            .filter(([, entry]) => entry.cache === target || entry.handle === target)
            .map(([id]) => id);
    let removed = 0;
    for (const id of ids) {
      const entry = this.#entries.get(id);
      if (!entry) continue;
      entry.unsub();
      entry.handle.detach();
      this.#entries.delete(id);
      removed += 1;
    }
    if (removed === 0) return 0;
    if (this.#selectedId !== null && !this.#entries.has(this.#selectedId)) {
      this.#selectedId = this.#entries.keys().next().value ?? null;
    }
    this.#generation += 1;
    this.#emit({
      ...this.#information(),
      rows: [],
      nextCursor: null,
      actions: null,
      snapshot: null,
    });
    void this.refresh();
    return removed;
  }

  /** Chooses which attached cache the snapshot, feed and actions refer to. */
  select(cacheId: string): void {
    if (!this.#entries.has(cacheId) || this.#selectedId === cacheId) return;
    this.#selectedId = cacheId;
    this.#generation += 1;
    this.#emit(this.#information());
    void this.refresh();
  }

  /**
   * Applies a panel mutation, flushes it, then refreshes.
   *
   * A disk-backed `scan()` sees committed rows, not the cache's pending queue: core
   * schedules even `writeMode: 'immediate'` on a `setTimeout(0)`, so a refresh issued
   * synchronously after `set()` reads stale metadata — and, worse, cancels the event's
   * debounced refresh that would have caught up. Flushing here closes that gap for every
   * panel action. A failed flush is swallowed on purpose: core already reports it and puts
   * the records back on the queue, so the UI should not pretend the mutation failed.
   */
  async commit(action: () => void | Promise<void> | undefined): Promise<void> {
    await action();
    const persistence = this.#current()?.cache.persistence as DevtoolsPersistenceLike | undefined;
    if (
      persistence !== undefined &&
      persistence.enabled !== false &&
      typeof persistence.flush === 'function'
    ) {
      try {
        await persistence.flush();
      } catch {
        // Contained by core's write queue — see the doc comment above.
      }
    }
    await this.refresh();
  }

  /** Rebuilds the snapshot and reads the first metadata page now. */
  async refresh(): Promise<void> {
    this.#generation += 1;
    const generation = this.#generation;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const entry = this.#current();
    if (!entry) {
      this.#emit({ ...EMPTY_STATE, caches: this.#information().caches });
      return;
    }
    let snapshot: DevtoolsSnapshot;
    let actions: DevtoolsActions;
    try {
      snapshot = entry.handle.snapshot({
        ...(this.#options.maxEntries === undefined ? {} : { maxEntries: this.#options.maxEntries }),
        ...(this.#hasScan(entry) ? { noEntries: true } : {}),
      });
      actions = entry.handle.actions();
    } catch (error) {
      this.#emit({ error: describe(error) });
      return;
    }
    this.#emit({
      ...this.#information(),
      snapshot,
      actions,
      error: null,
      rows: [],
      nextCursor: null,
      loading: true,
    });
    try {
      const page = await this.#readPage(entry, undefined);
      if (generation !== this.#generation || this.#isDisposed) return;
      this.#emit({ rows: page.rows, nextCursor: page.nextCursor, loading: false });
    } catch (error) {
      if (generation !== this.#generation || this.#isDisposed) return;
      this.#emit({ error: describe(error), loading: false });
    }
  }

  /** Fetches the next metadata page and appends it. A no-op when there is no cursor. */
  async loadMore(): Promise<void> {
    const entry = this.#current();
    const cursor = this.#state.nextCursor;
    if (!entry || cursor === null || this.#isDisposed) return;
    const generation = this.#generation;
    this.#emit({ loading: true });
    try {
      const page = await this.#readPage(entry, cursor);
      if (generation !== this.#generation || this.#isDisposed) return;
      this.#emit({
        rows: [...this.#state.rows, ...page.rows],
        nextCursor: page.nextCursor,
        loading: false,
      });
    } catch (error) {
      if (generation !== this.#generation || this.#isDisposed) return;
      this.#emit({ error: describe(error), loading: false });
    }
  }

  /**
   * Detaches every cache and cancels pending work without making the store unusable.
   *
   * React StrictMode mounts, cleans up and mounts again with the same refs; a permanent
   * `dispose()` in that cleanup would leave the second mount with a dead store. The hook
   * uses this, and reserves `dispose()` for a true teardown (tests, explicit callers).
   */
  release(): void {
    if (this.#isDisposed) return;
    this.#generation += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#removeAll();
    this.#emit({ ...EMPTY_STATE });
  }

  /** Removes all listeners, flushes and stops before the host unmounts. */
  dispose(): void {
    if (this.#isDisposed) return;
    this.#isDisposed = true;
    this.#generation += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#removeAll();
    this.#listeners.clear();
  }

  // ------------------------------------------------------------------ internals

  #canAttach(): boolean {
    return !this.#isDisposed && isDevtoolsEnabled(this.#options.enabled);
  }

  #current(): Attached | undefined {
    return this.#selectedId === null ? undefined : this.#entries.get(this.#selectedId);
  }

  #hasScan(entry: Attached): boolean {
    const persistence = entry.cache.persistence as DevtoolsPersistenceLike | undefined;
    return typeof persistence?.scan === 'function';
  }

  #emit(patch: Partial<DevtoolsStoreState>): void {
    if (this.#isDisposed) return;
    this.#state = { ...this.#state, ...patch };
    for (const listener of [...this.#listeners]) listener();
  }

  #removeAll(): void {
    for (const entry of this.#entries.values()) {
      entry.unsub();
      entry.handle.detach();
    }
    this.#entries.clear();
    this.#selectedId = null;
  }

  #information(): Pick<DevtoolsStoreState, 'caches' | 'selected'> {
    const caches: DevtoolsCacheInfo[] = [...this.#entries.values()].map(({ handle, cache }) => {
      const info: DevtoolsCacheInfo = {
        cacheId: handle.cacheId,
        size: metric(() => cache.size()),
        capacity: metric(() => cache.capacity()),
        selected: handle.cacheId === this.#selectedId,
      };
      if (handle.label !== undefined) info.label = handle.label;
      return info;
    });
    return { caches, selected: caches.find((info) => info.selected) ?? null };
  }

  #onEvent(): void {
    const entry = this.#current();
    if (!entry) return;
    this.#emit({ events: entry.handle.events() });
    // Snapshots are on demand, not per event: a burst of writes produces one rebuild after
    // the window, while the feed itself updates immediately.
    if (this.#timer !== null || this.#isDisposed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.refresh();
    }, this.#options.refreshMs ?? DEFAULT_REFRESH_MS);
  }

  /**
   * The single seam between the panel and storage. An adapter that implements `scan()`
   * yields metadata pages straight from IndexedDB; everything else falls back to the
   * bounded snapshot, which already caps rows instead of materialising `entries()`.
   */
  async #readPage(entry: Attached, cursor: string | undefined): Promise<DevtoolsScanPage> {
    const persistence = entry.cache.persistence as DevtoolsPersistenceLike | undefined;
    const scan = persistence?.scan;
    if (typeof scan === 'function') {
      return scan.call(
        persistence,
        {},
        {
          ...(cursor === undefined ? {} : { cursor }),
          limit: this.#options.maxEntries ?? DEFAULT_MAX_ENTRIES,
        },
      );
    }
    const now = Date.now();
    const snapshotRows = this.#state.snapshot?.payload.entries ?? [];
    return {
      rows: snapshotRows.map((row) => ({
        key: row.key,
        tags: row.tags,
        ttlMs: row.ttlMs,
        expiresAt: row.ttlMs === null ? null : now + row.ttlMs,
        storedAt: 0,
        size: estimateBytes(row.value),
      })),
      nextCursor: null,
      truncated: false,
    };
  }
}
