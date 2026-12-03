/**
 * A framework-free store behind both the hook and the panel.
 *
 * All of the interesting behaviour lives here rather than in React: attaching caches,
 * following the selected handle's feed, building bounded snapshots, reading paged disk
 * rows, and disposing cleanly. A `node:test` test can drive it with plain objects, which is
 * why the browser-style interaction suite can wait until Stage 3 instead of being faked
 * with a DOM shim today.
 */
import { CrossTabNetwork, attach as attachToCache } from '@blaze-cache/devtools';
import type {
  CrossTabCacheRef,
  CrossTabChannel,
  DevtoolsActionPayload,
  DevtoolsActions,
  DevtoolsCacheLike,
  DevtoolsEnvelope,
  DevtoolsEvent,
  DevtoolsHandle,
  DevtoolsPersistenceLike,
  DevtoolsScanPage,
  DevtoolsScanRow,
  DevtoolsSnapshot,
  RemoteTab,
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

/** Cross-tab aggregation: one `blaze-cache:devtools:${namespace}` channel per namespace. */
export interface CrossTabStoreOptions {
  namespace: string;
  /** Remote tabs tracked at once. Default 8; a `hello` beyond it is never queued. */
  maxTabs?: number;
  /** Injected channel (tests / future medium). Default: a real `BroadcastChannel`. */
  channel?: CrossTabChannel;
  /** Overrides this tab's id (tests). Default: the shared per-tab `TAB_ID`. */
  tabId?: string;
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
  /** Remote tabs known on the cross-tab channel; empty when aggregation is off. */
  tabs: readonly RemoteTab[];
  /** `hello`s ignored because `maxTabs` was reached — rendered as an "N more tabs" note. */
  hiddenTabs: number;
  /** The remote tab being inspected, or `null` for this tab's own caches. */
  targetTab: string | null;
}

export interface DevtoolsStoreOptions {
  enabled?: boolean;
  label?: string;
  maxEvents?: number;
  maxEntries?: number;
  refreshMs?: number;
  crossTab?: CrossTabStoreOptions;
}

interface Attached {
  handle: DevtoolsHandle;
  cache: DevtoolsCacheLike;
  /** Feed subscription — held separately so a re-attach cannot double-subscribe. */
  unsub: () => void;
}

const DEFAULT_MAX_ENTRIES = 100;
/**
 * The event-to-rebuild window: 250 ms (4 Hz). The feed still updates per event — only
 * the snapshot rebuild is coalesced — so a busy cache cannot rebuild faster than the
 * panel can be read. Opt out per store with `refreshMs`.
 */
const DEFAULT_REFRESH_MS = 250;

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
  tabs: [],
  hiddenTabs: 0,
  targetTab: null,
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

/**
 * Metadata rows derived from a snapshot page — the no-`scan()` fallback, reused for a
 * remote tab's `tab-state`, which carries a snapshot and never a scan cursor.
 */
function rowsFromSnapshot(snapshot: DevtoolsSnapshot | null): DevtoolsScanRow[] {
  if (snapshot === null) return [];
  const now = Date.now();
  return snapshot.payload.entries.map((row) => ({
    key: row.key,
    tags: row.tags,
    ttlMs: row.ttlMs,
    expiresAt: row.ttlMs === null ? null : now + row.ttlMs,
    storedAt: 0,
    size: estimateBytes(row.value),
  }));
}

/** The methods a cross-tab action may run on the receiving store. Reads are excluded:
 * a raw value never crosses tabs, and a summary is served from the received snapshot. */
const REMOTE_METHODS: readonly string[] = [
  'set',
  'delete',
  'clear',
  'invalidateTags',
  'prune',
  'touch',
  'resetStats',
  'flush',
  'hydrate',
  'rotate',
];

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
  /** The cross-tab network; `null` while aggregation is off (the zero-cost default). */
  #network: CrossTabNetwork | null = null;
  #networkSpec: CrossTabStoreOptions | null = null;
  /** The remote tab being inspected; `null` mirrors `state.targetTab`. */
  #targetTab: string | null = null;
  /** Stable identity for the remote action proxy, so `actions` does not churn per emit. */
  #remoteFor: { tabId: string; actions: DevtoolsActions } | null = null;

  constructor(options: DevtoolsStoreOptions = {}) {
    this.#options = { ...options };
    // Headless ergonomics: a store constructed with `crossTab` aggregates immediately;
    // the hook's later `configure()` then finds it already matching and does nothing.
    if (this.#canAttach()) this.#syncNetwork();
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
    if (this.#canAttach()) {
      this.#syncNetwork();
    } else {
      // A disabled panel aggregates nothing: close the channel as well as the listeners.
      this.#closeNetwork();
    }
    if (!this.#canAttach() && this.#entries.size > 0) {
      // Invalidate in-flight refresh/readPage work first: without this bump a pending
      // `snapshotAsync` resumes after teardown and re-populates the disabled store with
      // a stale snapshot from a detached handle.
      this.#generation += 1;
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
      this.#announce();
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
    // Nothing local left to act through means nothing to address a remote action from.
    if (this.#entries.size === 0 && this.#targetTab !== null) {
      this.#targetTab = null;
      this.#remoteFor = null;
    }
    const viewingRemote = this.#targetTab !== null;
    this.#generation += 1;
    this.#announce();
    this.#emit({
      ...this.#information(),
      // A remote view survives local detach churn; only the local view resets here.
      ...(viewingRemote ? {} : { rows: [], nextCursor: null, actions: null, snapshot: null }),
      targetTab: this.#targetTab,
    });
    void this.refresh();
    return removed;
  }

  /** Chooses which attached cache the snapshot, feed and actions refer to. */
  select(cacheId: string): void {
    if (!this.#entries.has(cacheId)) return;
    const leavingRemote = this.#targetTab !== null;
    if (this.#selectedId === cacheId && !leavingRemote) return;
    this.#selectedId = cacheId;
    if (leavingRemote) {
      this.#targetTab = null;
      this.#remoteFor = null;
    }
    this.#generation += 1;
    // The rebuild is idle-sliced now: clear the previous cache's view instead of
    // showing it under the new selection until the build lands.
    this.#emit({
      ...this.#information(),
      targetTab: this.#targetTab,
      snapshot: null,
      rows: [],
      nextCursor: null,
      actions: null,
      loading: true,
    });
    void this.refresh();
  }

  /**
   * Inspects a remote tab's latest `tab-state`; `null` returns to this tab's own caches.
   * The snapshot, rows and action bundle switch together, so a mutation issued while a
   * remote tab is selected is addressed to that tab instead of applied locally.
   */
  selectTab(tabId: string | null): void {
    if (tabId !== null) {
      const tab = this.#network?.tabs.find((candidate) => candidate.tabId === tabId);
      if (tab === undefined) return;
      this.#targetTab = tabId;
      this.#generation += 1;
      this.#emit(this.#remoteView(tab));
      return;
    }
    if (this.#targetTab === null) return;
    this.#targetTab = null;
    this.#remoteFor = null;
    this.#generation += 1;
    if (this.#entries.size > 0) {
      // Same rule as select(): the remote summary must not outlive its tab selection.
      this.#emit({
        targetTab: null,
        snapshot: null,
        rows: [],
        nextCursor: null,
        actions: null,
        loading: true,
      });
      void this.refresh();
    } else {
      this.#emit({
        snapshot: null,
        rows: [],
        nextCursor: null,
        actions: null,
        loading: false,
        error: null,
        targetTab: null,
      });
    }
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
      // Nothing local to show — and with nothing local, no remote tab can be addressed.
      this.#targetTab = null;
      this.#remoteFor = null;
      this.#emit({
        ...EMPTY_STATE,
        caches: this.#information().caches,
        tabs: this.#state.tabs,
        hiddenTabs: this.#state.hiddenTabs,
      });
      return;
    }
    let snapshot: DevtoolsSnapshot | null;
    let actions: DevtoolsActions;
    let broadcast: DevtoolsSnapshot;
    try {
      snapshot = await entry.handle.snapshotAsync(
        {
          ...(this.#options.maxEntries === undefined
            ? {}
            : { maxEntries: this.#options.maxEntries }),
          ...(this.#hasScan(entry) ? { noEntries: true } : {}),
        },
        // Every refresh bumps the generation, so a superseded build stops between slices
        // instead of finishing work nobody will see — and the guard below keeps its
        // result from ever reaching the panel.
        { aborted: () => generation !== this.#generation || this.#isDisposed },
      );
      if (snapshot === null || generation !== this.#generation || this.#isDisposed) return;
      actions = entry.handle.actions();
      broadcast = snapshot;
      if (this.#hasScan(entry) && this.#network !== null) {
        // A paged cache's local snapshot skips entries (the panel reads them via
        // `scan()`), but a remote tab has no scan cursor — broadcast a bounded,
        // entries-bearing build instead, or remote inspection would always see
        // "No entries on this page." for the common persistence configuration.
        const bounded = await entry.handle.snapshotAsync(
          this.#options.maxEntries === undefined ? {} : { maxEntries: this.#options.maxEntries },
          { aborted: () => generation !== this.#generation || this.#isDisposed },
        );
        if (bounded === null || generation !== this.#generation || this.#isDisposed) return;
        broadcast = bounded;
      }
    } catch (error) {
      this.#emit({ error: describe(error) });
      return;
    }
    // Our own summary rides the refresh cadence. It is value-free by construction: the
    // store never attaches with `valueMode: 'full'`, so entries are summaries only.
    this.#postState(broadcast);
    if (this.#targetTab !== null) {
      // The panel inspects a remote tab: this rebuild only feeds the broadcast and must
      // not clobber that view.
      this.#emit({ ...this.#information(), error: null });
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
      const page = await this.#readPage(entry, undefined, snapshot);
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
    // After `#removeAll`, so the network's teardown never schedules a page read.
    this.#closeNetwork();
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
    this.#closeNetwork();
    this.#listeners.clear();
  }

  // ------------------------------------------------------------------ internals

  #canAttach(): boolean {
    return !this.#isDisposed && isDevtoolsEnabled(this.#options.enabled);
  }

  // --------------------------------------------------------------- cross-tab

  /** Opens, recreates or closes the cross-tab network to match the `crossTab` option. */
  #syncNetwork(): void {
    const spec = this.#options.crossTab;
    if (spec === undefined) {
      this.#closeNetwork();
      return;
    }
    const current = this.#networkSpec;
    const unchanged =
      this.#network !== null &&
      !this.#network.closed &&
      current !== null &&
      current.namespace === spec.namespace &&
      current.maxTabs === spec.maxTabs &&
      current.channel === spec.channel;
    if (unchanged) return;
    this.#closeNetwork();
    this.#openNetwork(spec);
  }

  #openNetwork(spec: CrossTabStoreOptions): void {
    const network = new CrossTabNetwork(spec, {
      onTabs: (tabs, hidden) => {
        if (this.#isDisposed) return;
        if (this.#targetTab !== null) {
          const tab = tabs.find((candidate) => candidate.tabId === this.#targetTab);
          if (tab === undefined) {
            // The tab we were inspecting left: fall back to this tab's own caches. The
            // departed tab's view is dropped outright — with no local caches there is no
            // follow-up refresh, so a stale snapshot/rows/actions would otherwise render
            // under this tab's chrome forever.
            this.#targetTab = null;
            this.#remoteFor = null;
            this.#emit({
              tabs,
              hiddenTabs: hidden,
              targetTab: null,
              snapshot: null,
              rows: [],
              nextCursor: null,
              actions: null,
              loading: false,
            });
            if (this.#entries.size > 0) void this.refresh();
            return;
          }
          // The viewed tab's tab-state just arrived: refresh the remote view, not just the list.
          this.#emit({ tabs, hiddenTabs: hidden, ...this.#remoteView(tab) });
          return;
        }
        this.#emit({ tabs, hiddenTabs: hidden, targetTab: this.#targetTab });
      },
      onAction: (envelope) => {
        void this.#runRemote(envelope);
      },
    });
    this.#network = network;
    this.#networkSpec = spec;
    this.#announce();
    this.#emit({
      tabs: network.tabs,
      hiddenTabs: network.hiddenTabs,
      targetTab: this.#targetTab,
    });
  }

  /** Says `bye` and stops aggregating. Idempotent; the store re-opens on the next mount. */
  #closeNetwork(): void {
    const network = this.#network;
    if (network === null) return;
    network.close();
    this.#network = null;
    this.#networkSpec = null;
    this.#remoteFor = null;
    const hadRemote =
      this.#state.tabs.length > 0 || this.#state.hiddenTabs > 0 || this.#targetTab !== null;
    this.#targetTab = null;
    if (!hadRemote) return;
    if (this.#entries.size > 0 && !this.#isDisposed) {
      this.#emit({ tabs: [], hiddenTabs: 0, targetTab: null });
      void this.refresh();
    } else {
      this.#emit({ ...EMPTY_STATE, tabs: [], hiddenTabs: 0 });
    }
  }

  /** Re-announces the attached caches; an empty list reads as "this tab has nothing". */
  #announce(): void {
    if (this.#network === null) return;
    const caches: CrossTabCacheRef[] = [...this.#entries.values()].map(({ handle }) =>
      handle.label === undefined
        ? { cacheId: handle.cacheId, clientId: handle.clientId }
        : { cacheId: handle.cacheId, clientId: handle.clientId, label: handle.label },
    );
    this.#network.announce(caches);
  }

  /** Broadcasts this tab's bounded summary on the refresh cadence. */
  #postState(snapshot: DevtoolsSnapshot): void {
    const entry = this.#current();
    if (this.#network === null || entry === undefined) return;
    this.#network.postState(snapshot, {
      clientId: entry.handle.clientId,
      cacheId: entry.handle.cacheId,
    });
  }

  /** Runs an action another panel addressed here (or broadcast) through this store. */
  async #runRemote(envelope: DevtoolsEnvelope<DevtoolsActionPayload>): Promise<void> {
    if (this.#isDisposed) return;
    const { method, args } = envelope.payload;
    if (!REMOTE_METHODS.includes(method)) return;
    const entry = this.#current();
    if (entry === undefined) return; // No cache here owns the mutation.
    try {
      const actions = entry.handle.actions() as unknown as Record<string, unknown>;
      const fn = actions[method];
      if (typeof fn !== 'function') return;
      await this.commit(
        () => (fn as (...callArgs: unknown[]) => unknown).apply(actions, args) as Promise<void>,
      );
    } catch (error) {
      this.#emit({ error: describe(error) });
    }
  }

  /** The render patch for inspecting a remote tab: its summary, rows and action bundle. */
  #remoteView(tab: RemoteTab): Partial<DevtoolsStoreState> {
    const snapshot = tab.snapshot;
    return {
      ...this.#information(),
      targetTab: tab.tabId,
      snapshot,
      rows: rowsFromSnapshot(snapshot),
      nextCursor: null,
      loading: false,
      error: null,
      actions: snapshot === null ? null : this.#remoteActions(tab.tabId),
    };
  }

  /**
   * The action bundle for a remote tab: mutations are posted as addressed envelopes,
   * reads are served from the received summary (a raw value never crosses tabs), and
   * every result is fire-and-forget — the sender learns what happened from the tab's
   * next `tab-state`, not from a return value.
   */
  #remoteActions(tabId: string): DevtoolsActions {
    if (this.#remoteFor?.tabId === tabId) return this.#remoteFor.actions;
    const post = (method: string, args: unknown[]): void => {
      const network = this.#network;
      const entry = this.#current();
      if (network === null || entry === undefined) return;
      network.postAction({
        method,
        args,
        targetTab: tabId,
        clientId: entry.handle.clientId,
        cacheId: entry.handle.cacheId,
      });
    };
    const unavailable = (what: string): Error =>
      new Error(
        `[blaze-cache] cross-tab: ${what} reads a raw value, which never crosses tabs — inspect the summary instead.`,
      );
    const actions: DevtoolsActions = {
      get: (key) => {
        throw unavailable(`get(${key})`);
      },
      peek: (key) => {
        throw unavailable(`peek(${key})`);
      },
      summary: (key) => {
        const snapshot = this.#state.snapshot;
        const entry = snapshot?.payload.entries.find((candidate) => candidate.key === key);
        if (entry === undefined || snapshot === null) {
          throw new Error(`[blaze-cache] key not found in the remote snapshot: ${key}`);
        }
        return entry.value;
      },
      set: (key, value, options) => {
        post('set', [key, value, options]);
      },
      delete: (key) => {
        post('delete', [key]);
        return true;
      },
      clear: () => {
        post('clear', []);
      },
      invalidateTags: (...tags) => {
        post('invalidateTags', tags);
        return [];
      },
      prune: () => {
        post('prune', []);
        return [];
      },
      touch: (key, options) => {
        post('touch', [key, options]);
        return true;
      },
      resetStats: () => {
        post('resetStats', []);
      },
      flush: () => {
        post('flush', []);
        return Promise.resolve();
      },
      hydrate: () => {
        post('hydrate', []);
        return Promise.resolve();
      },
      rotate: (generation) => {
        post('rotate', [generation]);
        return Promise.resolve();
      },
    };
    this.#remoteFor = { tabId, actions };
    return actions;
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
  async #readPage(
    entry: Attached,
    cursor: string | undefined,
    snapshot: DevtoolsSnapshot | null = this.#state.snapshot,
  ): Promise<DevtoolsScanPage> {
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
    return {
      rows: rowsFromSnapshot(snapshot),
      nextCursor: null,
      truncated: false,
    };
  }
}
