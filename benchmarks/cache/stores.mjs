/**
 * The blaze caches under test.
 *
 * This module is shared by the Node suite (`./adapters.mjs`) and the browser workspace
 * (`../browser/`). The only environment-specific piece is *where the wasm comes from*: Node
 * reads the binary off disk, the browser lets `@blaze-cache/core` fetch its own asset. Callers
 * pass a `wasmProvider` to {@link buildRegistry}; when it yields nothing, `createCache` uses its
 * default URL path.
 *
 * The suite measures **blaze against previous versions of blaze**, not against other
 * libraries: every registry entry is a `@blaze-cache/core` configuration (plain, opt-in
 * JS-authoritative storage, zero-copy bytes, persistence, tiered, and the query indexes +
 * one live subscription a mounted binding holds), so a run's rows are like-for-like modes
 * of one implementation and a release A/B compares them across trees.
 *
 * Every adapter exposes the same synchronous surface — `get`, `set(key, value, options?)`,
 * `delete`, `size`, `clear`, `dispose` — as a one-call-deep class wrapper.
 *
 * The persistence adapters add an async layer: `flush()`, `hydrate()`, `storeClear()`,
 * `seedRecords()` and `storeSize()`. Only the two persistence scenarios call those. blaze uses
 * its real write-through layer with a tiny in-memory `CachePersistence` adapter standing in
 * for IndexedDB on Node.
 */
import { createCache } from '@blaze-cache/core';
import { subscribeValue } from '@blaze-cache/integration-core';

// ------------------------------------------------------------------ stores

/** `@blaze-cache/core` in opt-in JS-authoritative mode (`storage: 'js'`). */
export class BlazeJsAdapter {
  #cache;

  constructor(cache) {
    this.#cache = cache;
  }

  static async create({ capacity, wasm } = {}) {
    const cache = await createCache({
      ...(wasm === undefined ? {} : { wasm }),
      persistence: false,
      capacity,
      storage: 'js',
    });
    return new BlazeJsAdapter(observe(cache));
  }

  get(key) {
    return this.#cache.get(key);
  }

  set(key, value, options) {
    this.#cache.set(key, value, options);
  }

  delete(key) {
    return this.#cache.delete(key);
  }

  invalidateTags(...tags) {
    return this.#cache.invalidateTags(...tags);
  }

  size() {
    return this.#cache.size();
  }

  clear() {
    this.#cache.clear();
  }

  dispose() {
    return this.#cache.dispose();
  }
}

/** `@blaze-cache/core` using the optional zero-copy byte value path. */
export class BlazeBytesAdapter {
  #cache;

  constructor(cache) {
    this.#cache = cache;
  }

  static async create({ capacity, wasm } = {}) {
    const cache = await createCache({
      ...(wasm === undefined ? {} : { wasm }),
      persistence: false,
      capacity,
    });
    return new BlazeBytesAdapter(observe(cache));
  }

  get(key) {
    // The headline is the genuinely zero-copy read; the harness only consumes a boolean.
    return this.#cache.getBytes(key);
  }

  set(key, value, options) {
    this.#cache.setBytes(key, value, options);
  }

  delete(key) {
    return this.#cache.delete(key);
  }

  invalidateTags(...tags) {
    return this.#cache.invalidateTags(...tags);
  }

  size() {
    return this.#cache.size();
  }

  clear() {
    this.#cache.clear();
  }

  dispose() {
    return this.#cache.dispose();
  }
}

/** `@blaze-cache/core` over the real wasm module. */
export class BlazeAdapter {
  #cache;

  constructor(cache) {
    this.#cache = cache;
  }

  static async create({ capacity, wasm } = {}) {
    const cache = await createCache({
      ...(wasm === undefined ? {} : { wasm }),
      persistence: false,
      capacity,
    });
    return new BlazeAdapter(observe(cache));
  }

  get(key) {
    return this.#cache.get(key);
  }

  set(key, value, options) {
    this.#cache.set(key, value, options);
  }

  delete(key) {
    return this.#cache.delete(key);
  }

  invalidateTags(...tags) {
    return this.#cache.invalidateTags(...tags);
  }

  size() {
    return this.#cache.size();
  }

  clear() {
    this.#cache.clear();
  }

  dispose() {
    return this.#cache.dispose();
  }

  getMany(keys) {
    return this.#cache.getMany(keys);
  }

  setMany(entries) {
    const n = entries.length;
    const keys = new Array(n);
    const values = new Array(n);
    const ttlMs = new Float64Array(n);
    const tagsFlat = [];
    const tagOffsets = new Uint32Array(n + 1);
    tagOffsets[0] = 0;
    for (let i = 0; i < n; i += 1) {
      const entry = entries[i];
      keys[i] = entry.key;
      values[i] = entry.value;
      ttlMs[i] = entry.options?.ttlMs ?? -1;
      const tags = entry.options?.tags ?? [];
      for (const tag of tags) tagsFlat.push(tag);
      tagOffsets[i + 1] = tagsFlat.length;
    }
    this.#cache.setMany(keys, values, ttlMs, tagsFlat, tagOffsets);
  }

  hasMany(keys) {
    return this.#cache.hasMany(keys).map((v) => v === 1);
  }

  deleteMany(keys) {
    return this.#cache.deleteMany(keys).map((v) => v === 1);
  }
}

// --------------------------------------------------------------- persistence

/** A `Map`-backed `CachePersistence` — IndexedDB's semantics without a browser. */
export class MemoryPersistence {
  #rows = new Map();

  get size() {
    return this.#rows.size;
  }

  async load() {
    return [...this.#rows.values()];
  }

  async save(records) {
    for (const record of records) this.#rows.set(record.key, record);
  }

  async remove(keys) {
    for (const key of keys) this.#rows.delete(key);
  }

  async clear() {
    this.#rows.clear();
  }

  async keys() {
    return [...this.#rows.keys()];
  }

  async write({ clear, save, remove }) {
    if (clear) this.#rows.clear();
    await this.save(save ?? []);
    await this.remove(remove ?? []);
  }
}

/** Blaze's real write-through persistence, backed by `MemoryPersistence`. */
export class BlazePersistAdapter {
  #cache;
  #store;

  constructor(cache, store) {
    this.#cache = cache;
    this.#store = store;
  }

  static async create({ capacity, wasm } = {}) {
    const store = new MemoryPersistence();
    const cache = await createCache({
      ...(wasm === undefined ? {} : { wasm }),
      capacity,
      persistence: {
        adapter: store,
        debounceMs: 0,
        // The default caps a flush at 2 000 records; a capacity-sized flush must not be
        // silently truncated or the number would measure a partial flush.
        maxEntries: capacity,
      },
    });
    return new BlazePersistAdapter(observe(cache), store);
  }

  get(key) {
    return this.#cache.get(key);
  }

  set(key, value, options) {
    this.#cache.set(key, value, options);
  }

  delete(key) {
    return this.#cache.delete(key);
  }

  size() {
    return this.#cache.size();
  }

  clear() {
    this.#cache.clear();
  }

  dispose() {
    return this.#cache.dispose();
  }

  storeClear() {
    return this.#cache.persistence.clear();
  }

  seedRecords(records) {
    return this.#store.save(records);
  }

  storeSize() {
    return this.#store.size;
  }

  flush() {
    return this.#cache.flush();
  }

  hydrate() {
    return this.#cache.persistence.hydrate();
  }
}

/**
 * Blaze with **tiered offline storage** on (0.5.0-beta.4): identical SIEVE core, but disk is
 * the source of truth — every `set` is additionally stashed so a flush survives memory
 * eviction, and resident bytes are accounted against `maxBytes`. Storage is the built-in
 * `MemoryPersistence`, so nothing touches a real disk here; the tiered *bookkeeping* is what
 * is measured, alongside plain blaze in the hot-path scenarios.
 */
export class BlazeTieredAdapter extends BlazeAdapter {
  static async create({ capacity, wasm } = {}) {
    const cache = await createCache({
      ...(wasm === undefined ? {} : { wasm }),
      capacity,
      persistence: {
        adapter: new MemoryPersistence(),
        tiered: true,
        debounceMs: 0,
        // Same cap as BlazePersistAdapter: a capacity-sized workload must not be silently
        // truncated by the default per-flush record limit.
        maxEntries: capacity,
      },
    });
    return new BlazeTieredAdapter(observe(cache));
  }
}

/**
 * Blaze as a **mounted binding** sees it (0.6.0-rc.1): the opt-in query indexes on and one
 * live value subscription through the shared multiplexer — the two costs a framework
 * binding pays on top of the plain cache the moment a component subscribes. The row runs
 * the identical load beside plain blaze, so the gap between the two rows is that mounted
 * overhead, gated by `bench:ci` like every other blaze mode.
 */
export class BlazeBindingAdapter extends BlazeAdapter {
  #raw;
  #unsubscribe;

  constructor(cache, unsubscribe) {
    super(cache);
    this.#raw = cache;
    this.#unsubscribe = unsubscribe;
  }

  static async create({ capacity, wasm } = {}) {
    const cache = await createCache({
      ...(wasm === undefined ? {} : { wasm }),
      persistence: false,
      capacity,
      // What a query-capable binding turns on: the key/tag/expiry indexes `query()` reads.
      indexes: true,
    });
    const observed = observe(cache);
    // One live subscription on the key space the workloads actually write — a mounted
    // component's cheapest real shape. The listener is a noop: what is measured is the
    // dispatch the multiplexer does, not a consumer's render.
    const unsubscribe = subscribeValue(observed, 'key:0', () => {});
    return new BlazeBindingAdapter(observed, unsubscribe);
  }

  /** The raw cache — the teardown probe reads `multiplexerStats` off it. */
  get rawCache() {
    return this.#raw;
  }

  dispose() {
    // Unsubscribe first: a view left registered on a disposed cache is exactly the leak
    // this row must not hide.
    this.#unsubscribe();
    return super.dispose();
  }
}

// ----------------------------------------------------------- observation hook

/**
 * Optional hook fired whenever a *blaze* cache is created — only the blaze factories call
 * it. The browser benchmark mounts the real devtools panel through this (`--devtools`);
 * Node never sets it, so a detached run pays exactly one null branch per creation.
 *
 * @type {((cache: object) => void) | null}
 */
let cacheHook = null;

/** Installs the per-blaze-cache hook; pass `null` to remove it (the detached default). */
export function setCacheHook(hook) {
  cacheHook = hook;
}

/** Hands the freshly created cache to the hook, if any, and returns it unchanged. */
function observe(cache) {
  cacheHook?.(cache);
  return cache;
}

// --------------------------------------------------------------- registry

/**
 * Builds the adapter registry. Each factory asks the caller's `wasmProvider` for the binary
 * once per blaze instance; Node supplies bytes read from disk, the browser supplies nothing
 * and falls back to the package's own asset URL.
 *
 * @param {{wasmProvider?: () => Promise<Uint8Array | undefined>}} [options]
 */
export function buildRegistry({ wasmProvider } = {}) {
  const wasm = async () => (wasmProvider ? wasmProvider() : undefined);
  const blaze = async ({ capacity }) => BlazeAdapter.create({ capacity, wasm: await wasm() });

  const ADAPTERS = {
    blaze: { label: 'blaze-cache', create: blaze },
    'blaze-js': {
      label: 'blaze-cache (js storage)',
      create: async ({ capacity }) => BlazeJsAdapter.create({ capacity, wasm: await wasm() }),
    },
    'blaze-bytes': {
      label: 'blaze-cache (bytes)',
      create: async ({ capacity }) => BlazeBytesAdapter.create({ capacity, wasm: await wasm() }),
    },
    'blaze-persist': {
      label: 'blaze-cache + persistence',
      create: async ({ capacity }) => BlazePersistAdapter.create({ capacity, wasm: await wasm() }),
    },
    // Tiered mode on the hot path (0.5.0-beta.4): same SIEVE core, but every set is stashed
    // for a memory-independent flush and resident bytes are accounted. Measured inside the
    // feature scenarios so `bench:ci` gates the tiered bookkeeping against plain blaze.
    'blaze-tiered': {
      label: 'blaze-cache + tiered',
      create: async ({ capacity }) => BlazeTieredAdapter.create({ capacity, wasm: await wasm() }),
    },
    // A mounted binding (0.6.0-rc.1): query indexes on and one live value subscription
    // through the shared multiplexer — the incremental cost a framework binding pays on
    // top of plain blaze. Measured beside plain blaze in the hot-path scenarios, so
    // `bench:ci` gates the mounted overhead against the previous release.
    'blaze-binding': {
      label: 'blaze-cache + binding',
      create: async ({ capacity }) => BlazeBindingAdapter.create({ capacity, wasm: await wasm() }),
    },
  };

  return {
    ADAPTERS,
    createAdapter(name, options) {
      const entry = ADAPTERS[name];
      if (entry === undefined) throw new Error(`unknown adapter: ${name}`);
      return entry.create(options);
    },
    adapterLabel(name) {
      const entry = ADAPTERS[name];
      if (entry === undefined) throw new Error(`unknown adapter: ${name}`);
      return entry.label;
    },
  };
}
