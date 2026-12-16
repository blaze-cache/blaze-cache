/**
 * The conformance harness — `@blaze-cache/integration-core/testing`.
 *
 * Every binding (React today, Vue/Svelte/Solid next) is a thin shell over the same runtime,
 * so the semantics that must not drift — by-reference values, exact teardown, coalescing,
 * purge scope, error isolation, the eviction rule — are asserted **once**, here, through a
 * ~50-line adapter:
 *
 * ```ts
 * const report = await runConformanceSuite({
 *   id: 'react',
 *   cache,
 *   mount: async (initial) => { … render a hook … },
 * });
 * ```
 *
 * The suite is framework-agnostic on purpose: it knows nothing about rendering, effects or
 * DOM. It drives the adapter's four verbs (`read`/`mutate`/`emit`/`unmount`) plus the cache
 * underneath, and reports one result per case. React's own tests then assert the React-shaped
 * details (StrictMode double mount, concurrent transitions) on top of this floor.
 *
 * ## What is asserted
 *
 * | Case | The contract it pins down |
 * | --- | --- |
 * | `identity` | `read()` hands back the cache's **live reference** — no clone, no proxy — and an unrelated write does not change it |
 * | `zero-listeners` | `unmount()` returns the cache to exactly the listener state it had before `mount()` |
 * | `throttling` | a synchronous burst of N mutations produces at most one recompute in the window |
 * | `purge-scope` | `purgeKind` removes its own hierarchy and cannot reach a sibling or a look-alike kind |
 * | `error-isolation` | a throwing listener is reported once and its peers still run |
 * | `snapshot-skew` | an unknown snapshot version degrades to "no snapshot" on both sides of the bridge |
 * | `async-state` | `pending → error → ready → pending`, with `value` dropped when the data is gone |
 * | `evict-vs-invalidate` | eviction keeps the value (`stale`), invalidation clears it |
 * | `devtools-coexistence` | detaching a binding neither disturbs a co-attached wildcard listener nor leaves ours behind |
 * | `multiplexer-refcount` | N mounts share exactly one wildcard listener; the last unmount removes it |
 *
 * Cases run in order and clean up after themselves: keys they create are deleted and any
 * snapshot they stage is dropped before the report is returned, so a suite run leaves the
 * cache exactly as it found it.
 *
 * @packageDocumentation
 */

import type { BlazeCache, CacheEvent } from '@blaze-cache/core';

import type { BlazeAsyncState } from './async.js';
import { resolveKey } from './keys.js';
import {
  emitCacheEvent,
  instrumentCache,
  multiplexerStats,
  subscribeAsyncValue,
  subscribeValue,
} from './multiplexer.js';
import {
  clearRestored,
  makeSnapshotFromRecords,
  parseSnapshot,
  restoreSnapshot,
  stringifySnapshot,
  SNAPSHOT_VERSION,
} from './snapshot.js';
import { purgeKind } from './tags.js';

// ------------------------------------------------------------------- adapter

/** One mounted binding: the four verbs every adapter has to provide. */
export interface ConformanceMount<V = unknown> {
  /** The value the binding currently shows — the cache's live reference, or `undefined`. */
  read(): V | undefined;
  /** Writes `next` through the binding (its own key, its own stamp). */
  mutate(next: V): void;
  /**
   * Delivers a cache event to the binding as though the cache had raised it.
   *
   * Optional: the suite falls back to {@link emitCacheEvent}, which drives the shared
   * multiplexer directly. Provide it only when the binding has its own delivery path.
   */
  emit?(event: CacheEvent<V>): void;
  /**
   * The cache key the binding reads and writes, when the adapter knows it.
   *
   * Optional: the suite discovers it by scanning the cache for the mounted value. It is
   * exposed so an adapter can be exact instead of searched.
   */
  key?: string;
  /** Tears the binding down. Must be idempotent — StrictMode unmounts twice. */
  unmount(): void;
}

/** What a binding supplies to {@link runConformanceSuite}. */
export interface ConformanceAdapter<V = unknown> {
  /**
   * Mounts a binding, optionally seeded with `initial`.
   *
   * Synchronous and asynchronous adapters are both accepted; the suite awaits the result.
   * `initial` should become what `read()` returns — either the binding writes it to the
   * cache itself or it holds it until the first mutation.
   */
  mount(initial?: V): ConformanceMount<V> | Promise<ConformanceMount<V>>;
  /**
   * The cache the binding is bound to.
   *
   * Read when `options.cache` is absent. Every case except `identity` and `snapshot-skew`
   * needs one, so a suite with no cache at all fails `setup` rather than skipping nine
   * cases and reporting a hollow pass.
   */
  readonly cache?: BlazeCache<V>;
  /**
   * The number of listeners the **binding** currently holds — its own subscriptions, not
   * the multiplexer's.
   *
   * When present, `zero-listeners` asserts it returns to its pre-mount baseline. When
   * absent that half of the case leans on {@link multiplexerStats}, which is always
   * available.
   */
  listenerCount?(): number;
  /**
   * A monotonic counter of the binding's recomputes (renders, store updates, effects).
   *
   * When present, `throttling` asserts a burst of 10 mutations moves it by at most 1.
   */
  recomputes?(): number;
  /** A stable name for reports, e.g. `'react'`. */
  readonly id?: string;
}

// ------------------------------------------------------------------- report

/** Outcome of one case. */
export type ConformanceStatus = 'pass' | 'fail' | 'skipped';

/** One case's result. */
export interface ConformanceCaseResult {
  /** Stable case name — see {@link CONFORMANCE_CASE_NAMES}. */
  name: string;
  status: ConformanceStatus;
  /** Evidence for a pass, the reason for a skip, or context for a failure. */
  detail?: string;
  /** The thrown value when `status` is `'fail'`. */
  error?: unknown;
  durationMs: number;
}

/** The outcome of a whole suite run. */
export interface ConformanceReport {
  /** The adapter's `id`, or `'adapter'`. */
  id: string;
  total: number;
  passed: number;
  failed: number;
  /** Skips never fail a run — they record that a case could not be exercised. */
  skipped: number;
  /** `failed === 0`. */
  ok: boolean;
  cases: ConformanceCaseResult[];
  durationMs: number;
}

/**
 * Thrown when a suite fails and `throwOnFail` is left at its default.
 *
 * Carries the full {@link ConformanceReport}, so a caller can log `error.report.cases`
 * for the detail instead of parsing the message.
 */
export class ConformanceError extends Error {
  readonly report: ConformanceReport;

  constructor(report: ConformanceReport) {
    const failures = report.cases.filter((entry) => entry.status === 'fail');
    super(
      `[blaze-cache] conformance suite failed for "${report.id}": ` +
        `${failures.length} of ${report.total} case(s) failed\n` +
        failures
          .map((entry) => `  ✗ ${entry.name} — ${entry.detail ?? String(entry.error)}`)
          .join('\n'),
    );
    this.name = 'ConformanceError';
    this.report = report;
  }
}

/** Renders a report as plain text — for CI logs and `node:test` diagnostics. */
export function formatConformanceReport(report: ConformanceReport): string {
  const lines = [
    `conformance: ${report.id} — ${report.passed} passed, ${report.failed} failed, ` +
      `${report.skipped} skipped of ${report.total} in ${report.durationMs}ms`,
  ];
  for (const entry of report.cases) {
    const tag = entry.status === 'pass' ? '[ok]  ' : entry.status === 'fail' ? '[FAIL]' : '[skip]';
    lines.push(`  ${tag} ${entry.name}${entry.detail === undefined ? '' : ` — ${entry.detail}`}`);
    if (entry.status === 'fail' && entry.error !== undefined) {
      lines.push(
        `         ${entry.error instanceof Error ? entry.error.message : String(entry.error)}`,
      );
    }
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ options

/** Options for {@link runConformanceSuite}. */
export interface ConformanceOptions {
  /**
   * The cache to drive, when the adapter does not expose one.
   *
   * A cache created with `persistence: false` keeps the suite free of IndexedDB; nothing
   * here writes through persistence or publishes to other tabs either way.
   */
  cache?: BlazeCache<any>;
  /** Overrides the adapter's `listenerCount()` — useful when the binding hides it. */
  listenerCount?(): number;
  /** Throw a {@link ConformanceError} when a case fails. Defaults to `true`. */
  throwOnFail?: boolean;
  /** Namespace for every key the suite writes. Defaults to a unique one per run. */
  keyPrefix?: string;
  /** Coalescing window used by `throttling`. Defaults to `0` (microtask batching). */
  throttleMs?: number;
  /** Called with each result as soon as it is known — for progressive test output. */
  onCase?: (result: ConformanceCaseResult) => void;
}

/** The case names, in execution order. */
export const CONFORMANCE_CASE_NAMES = [
  'identity',
  'zero-listeners',
  'throttling',
  'purge-scope',
  'error-isolation',
  'snapshot-skew',
  'async-state',
  'evict-vs-invalidate',
  'devtools-coexistence',
  'multiplexer-refcount',
] as const;

/** One of {@link CONFORMANCE_CASE_NAMES}. */
export type ConformanceCaseName = (typeof CONFORMANCE_CASE_NAMES)[number];

// ------------------------------------------------------------- case plumbing

/** Thrown to mark a case as skipped rather than failed. */
class SkipCase extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SkipCase';
  }
}

function skip(reason: string): never {
  throw new SkipCase(reason);
}

/** Fails the current case when `condition` is false. */
function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Awaits `unmount()`, which the spec types as `void` but adapters may implement async. */
async function settle(value: void | Promise<void>): Promise<void> {
  if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
    await value;
  }
}

/** Lets queued microtasks (and any zero-delay timer) run. */
function tick(ms = 0): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Finds the cache key holding `value` by identity — how the suite learns an adapter's key. */
function findKey<V>(cache: BlazeCache<V>, value: V): string | undefined {
  if (value === undefined) return undefined;
  for (const key of cache.keys()) {
    if (Object.is(cache.peek(key), value)) return key;
  }
  return undefined;
}

interface CaseContext<V> {
  adapter: ConformanceAdapter<V>;
  cache: BlazeCache<V>;
  /** A suite-owned key under the run's prefix, registered for cleanup. */
  key(...parts: string[]): string;
  /** Adopts the key a mount reads and writes, so cleanup removes it too. */
  adopt(mount: ConformanceMount<V>, seed: V): string | undefined;
  /** Delivers an event through the binding's own path, or the multiplexer's. */
  deliver(mount: ConformanceMount<V>, event: CacheEvent<V>): void;
  /** The binding's own listener count, when it exposes one. */
  bindingListeners(): number | undefined;
  /** Coalescing window used by the `throttling` case. */
  throttleMs: number;
  tick(ms?: number): Promise<void>;
}

type CaseFn<V> = (ctx: CaseContext<V>) => Promise<string | void>;

// ---------------------------------------------------------------- the cases

async function identityCase<V>(ctx: CaseContext<V>): Promise<string> {
  const seed = { case: 'identity' } as unknown as V;
  const unrelatedKey = ctx.key('identity', 'unrelated');
  const mount = await ctx.adapter.mount(seed);
  ctx.adopt(mount, seed);
  try {
    const first = mount.read();
    expect(
      first !== undefined,
      'read() returned undefined right after mount(initial) — the binding never surfaced the value it was given.',
    );
    expect(
      Object.is(first, seed),
      'read() did not return the exact reference passed to mount() — the by-reference value contract forbids cloning or wrapping.',
    );

    mount.mutate(seed);
    const second = mount.read();
    expect(
      Object.is(first, second),
      'read() changed identity after writing the same reference back — mutate() must not clone the value.',
    );

    ctx.cache.set(unrelatedKey, { unrelated: true } as unknown as V);
    const third = mount.read();
    expect(
      Object.is(first, third),
      'read() changed identity after an unrelated mutation — a stable reference must survive writes to other keys.',
    );

    return 'live reference stable across mutate() and an unrelated write';
  } finally {
    await settle(mount.unmount());
  }
}

async function zeroListenersCase<V>(ctx: CaseContext<V>): Promise<string> {
  const seed = { case: 'zero-listeners' } as unknown as V;
  const listenersBefore = ctx.bindingListeners();
  const statsBefore = multiplexerStats(ctx.cache);

  const mount = await ctx.adapter.mount(seed);
  ctx.adopt(mount, seed);
  const statsMounted = multiplexerStats(ctx.cache);
  expect(
    statsMounted.attached || statsBefore.attached,
    'mounting did not attach the shared wildcard listener — the binding is not wired to the cache at all.',
  );
  await settle(mount.unmount());
  await ctx.tick();

  const listenersAfter = ctx.bindingListeners();
  const statsAfter = multiplexerStats(ctx.cache);

  if (listenersBefore !== undefined && listenersAfter !== undefined) {
    expect(
      listenersAfter <= listenersBefore,
      `unmount left ${listenersAfter - listenersBefore} listener(s) behind ` +
        `(binding count ${listenersBefore} → ${listenersAfter}).`,
    );
  }
  expect(
    statsAfter.views <= statsBefore.views,
    `unmount left ${statsAfter.views - statsBefore.views} view(s) in the multiplexer ` +
      `(${statsBefore.views} → ${statsAfter.views}).`,
  );
  if (statsBefore.views === 0) {
    expect(
      !statsAfter.attached,
      'the shared wildcard listener is still attached after the last unmount — the drop log would stay switched on.',
    );
  }

  return (
    `binding listeners ${listenersBefore ?? 'n/a'} → ${listenersAfter ?? 'n/a'}; ` +
    `multiplexer views ${statsBefore.views} → ${statsAfter.views}, attached=${statsAfter.attached}`
  );
}

async function throttlingCase<V>(ctx: CaseContext<V>): Promise<string> {
  const key = ctx.key('throttling');
  const throttleMs = ctx.throttleMs;
  let notifications = 0;

  ctx.cache.set(key, { n: 0 } as unknown as V);
  const stop = subscribeValue(
    ctx.cache,
    key,
    () => {
      notifications += 1;
    },
    { throttleMs },
  );

  const parts: string[] = [];
  try {
    const burst = 10;
    for (let i = 0; i < burst; i += 1) ctx.cache.set(key, { n: i + 1 } as unknown as V);
    await ctx.tick(throttleMs + 5);
    expect(
      notifications === 1,
      `${burst} rapid mutations produced ${notifications} notifications — the window must coalesce them into one.`,
    );

    await ctx.tick(throttleMs + 5);
    expect(notifications === 1, 'the coalesced notification replayed on a later tick.');
    parts.push(`${burst} mutations → 1 notification`);

    const adapter = ctx.adapter;
    if (typeof adapter.recomputes === 'function') {
      const seed = { case: 'throttling' } as unknown as V;
      const mount = await adapter.mount(seed);
      ctx.adopt(mount, seed);
      try {
        await ctx.tick();
        const start = adapter.recomputes!();
        for (let i = 0; i < burst; i += 1) mount.mutate({ n: i + 1 } as unknown as V);
        await ctx.tick(throttleMs + 5);
        const delta = adapter.recomputes!() - start;
        expect(
          delta <= 1,
          `the binding recomputed ${delta} times for ${burst} rapid mutations — at most one in the window is allowed.`,
        );
        parts.push(`binding recomputes +${delta}`);
      } finally {
        await settle(mount.unmount());
      }
    }
    return parts.join('; ');
  } finally {
    stop();
  }
}

async function purgeScopeCase<V>(ctx: CaseContext<V>): Promise<string> {
  const own = ctx.key('purge', 'own');
  const sibling = ctx.key('purge', 'sibling');
  const lookalike = ctx.key('purge', 'lookalike');

  ctx.cache.set(own, { id: 'own' } as unknown as V, {
    tags: ['conformance', 'conformance:react', 'conformance:react:route'],
  });
  ctx.cache.set(sibling, { id: 'sibling' } as unknown as V, {
    tags: ['conformance', 'conformance:vue'],
  });
  ctx.cache.set(lookalike, { id: 'lookalike' } as unknown as V, { tags: ['conformancex'] });

  const removedChild = purgeKind(ctx.cache, 'conformance:react');
  expect(!ctx.cache.has(own), 'purgeKind(conformance:react) left its own record in place.');
  expect(
    removedChild.includes(own),
    `purgeKind(conformance:react) returned ${JSON.stringify(removedChild)} — it should name the keys it removed.`,
  );
  expect(
    ctx.cache.has(sibling),
    'purgeKind(conformance:react) removed a sibling kind (conformance:vue) — purging a child must never reach sideways.',
  );
  expect(
    ctx.cache.has(lookalike),
    'purgeKind(conformance:react) removed a look-alike kind (conformancex) — the hierarchy is segment-based, not a prefix match.',
  );

  purgeKind(ctx.cache, 'conformance');
  expect(
    !ctx.cache.has(sibling),
    'purgeKind(conformance) left a nested kind (conformance:vue) in place.',
  );
  expect(
    ctx.cache.has(lookalike),
    'purgeKind(conformance) removed conformancex — a name that merely starts with the same characters is not under it.',
  );

  return 'child purge stayed in its branch; parent purge swept children but not look-alikes';
}

async function errorIsolationCase<V>(ctx: CaseContext<V>): Promise<string> {
  const key = ctx.key('error-isolation');
  const seed = { n: 0 } as unknown as V;
  const next = { n: 1 } as unknown as V;
  ctx.cache.set(key, seed);

  let peerNotifications = 0;
  const reported: unknown[] = [];
  const stopPeer = subscribeValue(ctx.cache, key, () => {
    peerNotifications += 1;
  });
  const stopFailing = subscribeValue(
    ctx.cache,
    key,
    () => {
      throw new Error('blaze-cache conformance: intentional listener failure');
    },
    {
      onError: (error) => {
        reported.push(error);
      },
    },
  );

  const mount = await ctx.adapter.mount(seed);
  ctx.adopt(mount, seed);
  try {
    ctx.cache.set(key, next); // must not throw: a listener failure is contained, not propagated
    await ctx.tick();

    expect(peerNotifications >= 1, 'a peer listener did not run after another listener threw.');
    expect(
      reported.length === 1,
      `the failing listener should be reported exactly once through onError, got ${reported.length}.`,
    );
    expect(
      reported[0] instanceof Error &&
        /intentional listener failure/.test(String(reported[0].message)),
      `onError received something other than the listener's own error: ${String(reported[0])}`,
    );

    mount.mutate(next);
    await ctx.tick();
    expect(
      Object.is(mount.read(), next),
      'the binding stopped responding after a peer listener threw — isolation must be per listener, not per cache.',
    );

    return 'peer kept running; failure reported once; binding unaffected';
  } finally {
    stopFailing();
    stopPeer();
    await settle(mount.unmount());
  }
}

async function snapshotSkewCase<V>(ctx: CaseContext<V>): Promise<string> {
  const key = ctx.key('snapshot-skew');
  const records = [{ key, value: { n: 1 }, tags: ['conformance'] }];

  const current = makeSnapshotFromRecords(records, { capturedAt: 1 });
  const roundTrip = parseSnapshot(stringifySnapshot(current));
  expect(roundTrip !== null, 'a current-version snapshot did not survive stringify → parse.');
  expect(
    roundTrip?.records.length === 1 && roundTrip.records[0]?.key === key,
    'the round-tripped snapshot lost or rewrote its record.',
  );

  const skewed = makeSnapshotFromRecords(records, { version: SNAPSHOT_VERSION + 1, capturedAt: 1 });
  expect(
    parseSnapshot(stringifySnapshot(skewed)) === null,
    'an unknown snapshot version parsed successfully — a reader must degrade to "no snapshot".',
  );
  const restoredSkew = restoreSnapshot(ctx.cache, skewed);
  expect(
    restoredSkew.reason === 'unsupported-version' && restoredSkew.restored === 0,
    `restoreSnapshot() on an unknown version reported ${JSON.stringify(restoredSkew)} — expected no snapshot at all.`,
  );

  expect(parseSnapshot('{ not json') === null, 'malformed JSON parsed into a snapshot.');
  const malformed = restoreSnapshot(ctx.cache, { version: SNAPSHOT_VERSION, records: 'nope' });
  expect(
    malformed.reason === 'malformed',
    'a structurally invalid snapshot was not rejected as malformed.',
  );

  const restored = restoreSnapshot(ctx.cache, current);
  expect(
    restored.restored === 1 && restored.reason === null,
    `a current-version snapshot restored ${JSON.stringify(restored)} — the positive control must succeed.`,
  );

  return 'unknown version and malformed payloads degrade to no snapshot; current version round-trips';
}

async function asyncStateCase<V>(ctx: CaseContext<V>): Promise<string> {
  const key = ctx.key('async-state');
  const seed = { n: 1 } as unknown as V;
  const states: BlazeAsyncState<V>[] = [];
  let loads = 0;

  const stop = subscribeAsyncValue(
    ctx.cache,
    key,
    (state) => {
      states.push(state);
    },
    {
      load: () => {
        loads += 1;
        return Promise.reject(new Error('blaze-cache conformance: intentional loader failure'));
      },
    },
  );

  try {
    expect(states.length > 0, 'the async view never reported its initial state.');
    const initial = states[0]!;
    expect(
      initial.status === 'pending',
      `an absent key started as "${initial.status}" — it must start pending.`,
    );

    await ctx.tick();
    const errored = states[states.length - 1]!;
    expect(
      errored.status === 'error',
      `the rejected loader produced "${errored.status}" instead of "error".`,
    );
    expect(errored.error instanceof Error, 'the error state did not carry the loader failure.');
    expect(loads >= 1, 'the loader was never called for a pending state.');

    ctx.cache.set(key, seed);
    const ready = states[states.length - 1]!;
    expect(ready.status === 'ready', `a write produced "${ready.status}" instead of "ready".`);
    expect(
      Object.is(ready.value, seed),
      'the ready state did not carry the written value by reference.',
    );
    expect(ready.stale !== true, 'a fresh write must not be marked stale.');

    ctx.cache.delete(key);
    const pending = states[states.length - 1]!;
    expect(
      pending.status === 'pending',
      `deleting the key produced "${pending.status}" instead of "pending".`,
    );
    expect(
      !('value' in pending),
      'a pending state still carried the previous value — invalidation must clear it, unlike eviction.',
    );

    return `pending → error → ready → pending (${loads} loader call(s))`;
  } finally {
    stop();
  }
}

async function evictVsInvalidateCase<V>(ctx: CaseContext<V>): Promise<string> {
  const seed = { case: 'evict-vs-invalidate' } as unknown as V;
  const mount = await ctx.adapter.mount(seed);
  try {
    const key = ctx.adopt(mount, seed);
    expect(
      key !== undefined,
      'the adapter exposes no key and the mounted value is not in the cache — the case cannot target the binding.',
    );
    const found = key as string;
    expect(
      Object.is(mount.read(), seed),
      'read() did not return the mounted value before the events.',
    );

    // Eviction: the cache dropped it to stay in capacity, disk still holds it → keep, stale.
    ctx.deliver(mount, { type: 'evict', key: found, value: seed });
    await ctx.tick();
    expect(
      Object.is(mount.read(), seed),
      'the binding cleared the value on `evict` — eviction means "still there, possibly stale", not "the data is gone".',
    );

    // Invalidation: the data is gone → nothing to show.
    const tags = ctx.cache.tagsOf(found);
    if (tags.length > 0) ctx.cache.invalidateTags(...tags);
    else {
      ctx.cache.delete(found);
      ctx.deliver(mount, { type: 'invalidate', keys: [found], tags: [] });
    }
    await ctx.tick();
    expect(
      mount.read() === undefined,
      'the binding kept showing a value after `invalidate` — invalidation must clear what it removed.',
    );

    return 'evict kept the reference; invalidate cleared it';
  } finally {
    await settle(mount.unmount());
  }
}

async function devtoolsCoexistenceCase<V>(ctx: CaseContext<V>): Promise<string> {
  const probeKey = ctx.key('devtools-coexistence', 'probe');
  const seed = { case: 'devtools-coexistence' } as unknown as V;
  const statsBefore = multiplexerStats(ctx.cache);

  // The devtools stand-in: a plain wildcard listener, exactly what a panel registers.
  let devtoolsEvents = 0;
  const detachDevtools = ctx.cache.on(() => {
    devtoolsEvents += 1;
  });

  let mount: ConformanceMount<V> | undefined;
  try {
    mount = await ctx.adapter.mount(seed);
    ctx.adopt(mount, seed);
    const statsMounted = multiplexerStats(ctx.cache);
    expect(
      statsMounted.attached,
      'the binding did not attach the shared wildcard listener — there is nothing to coexist with.',
    );

    ctx.cache.set(probeKey, { n: 1 } as unknown as V);
    await ctx.tick();
    expect(
      devtoolsEvents >= 1,
      'the co-attached devtools listener saw no events while the binding was mounted.',
    );
    const whileMounted = devtoolsEvents;

    await settle(mount.unmount());
    mount = undefined;
    await ctx.tick();

    const statsAfter = multiplexerStats(ctx.cache);
    expect(
      statsAfter.views <= statsBefore.views,
      `detaching the binding left ${statsAfter.views - statsBefore.views} view(s) in the multiplexer.`,
    );
    if (statsBefore.views === 0) {
      expect(
        !statsAfter.attached,
        'the shared wildcard listener survived the binding — the drop log would stay switched on with nothing watching.',
      );
    }

    ctx.cache.set(probeKey, { n: 2 } as unknown as V);
    await ctx.tick();
    expect(
      devtoolsEvents > whileMounted,
      'detaching the binding broke the devtools listener — it stopped receiving events.',
    );
    const afterDetach = devtoolsEvents;

    ctx.cache.set(probeKey, { n: 3 } as unknown as V);
    await ctx.tick();
    expect(
      devtoolsEvents === afterDetach + 1,
      `the devtools listener received ${devtoolsEvents - afterDetach} event(s) for one mutation — exactly one is expected.`,
    );

    return `devtools saw ${devtoolsEvents} event(s) across mount/unmount with its own registration intact`;
  } finally {
    if (mount !== undefined) await settle(mount.unmount());
    detachDevtools();
  }
}

async function multiplexerRefcountCase<V>(ctx: CaseContext<V>): Promise<string> {
  const seedA = { case: 'refcount', n: 'a' } as unknown as V;
  const seedB = { case: 'refcount', n: 'b' } as unknown as V;

  const statsBefore = multiplexerStats(ctx.cache);
  const probe = instrumentCache(ctx.cache);
  const liveBefore = probe.count();

  let first: ConformanceMount<V> | undefined;
  let second: ConformanceMount<V> | undefined;
  try {
    first = await ctx.adapter.mount(seedA);
    ctx.adopt(first, seedA);
    second = await ctx.adapter.mount(seedB);
    ctx.adopt(second, seedB);

    const registered = probe.count() - liveBefore;
    const statsMounted = multiplexerStats(ctx.cache);
    if (statsBefore.attached) {
      expect(
        registered === 0,
        `the multiplexer registered ${registered} extra listener(s) although it was already attached — ` +
          'the whole point is that it attaches once.',
      );
    } else {
      expect(
        registered === 1,
        `two mounts registered ${registered} wildcard listener(s) on the cache — exactly one must be shared.`,
      );
    }
    expect(
      statsMounted.attached,
      'the shared wildcard listener is not attached while two mounts are live.',
    );

    await settle(first.unmount());
    first = undefined;
    await ctx.tick();
    expect(
      probe.count() - liveBefore === (statsBefore.attached ? 0 : 1),
      'the first unmount removed the shared wildcard listener the second mount still needs.',
    );

    await settle(second.unmount());
    second = undefined;
    await ctx.tick();
    const leftover = probe.count() - liveBefore;
    expect(leftover === 0, `the last unmount left ${leftover} wildcard listener(s) registered.`);

    const statsAfter = multiplexerStats(ctx.cache);
    expect(
      !statsAfter.attached,
      'the multiplexer still reports an attached listener after the last unmount.',
    );
    expect(
      statsAfter.views === statsBefore.views,
      `the multiplexer holds ${statsAfter.views} view(s) after teardown, started at ${statsBefore.views}.`,
    );

    return `two mounts → ${registered === 0 ? 'the pre-existing' : 'one shared'} listener; last unmount → 0`;
  } finally {
    if (first !== undefined) await settle(first.unmount());
    if (second !== undefined) await settle(second.unmount());
    probe.restore();
  }
}

// -------------------------------------------------------------- the registry

const CASES: ReadonlyArray<readonly [ConformanceCaseName, CaseFn<any>]> = [
  ['identity', identityCase],
  ['zero-listeners', zeroListenersCase],
  ['throttling', throttlingCase],
  ['purge-scope', purgeScopeCase],
  ['error-isolation', errorIsolationCase],
  ['snapshot-skew', snapshotSkewCase],
  ['async-state', asyncStateCase],
  ['evict-vs-invalidate', evictVsInvalidateCase],
  ['devtools-coexistence', devtoolsCoexistenceCase],
  ['multiplexer-refcount', multiplexerRefcountCase],
];

// ------------------------------------------------------------------- runner

let runSequence = 0;

/**
 * Runs the conformance suite against a binding.
 *
 * @param adapter - the binding's adapter; see {@link ConformanceAdapter}.
 * @param options - see {@link ConformanceOptions}.
 * @returns a {@link ConformanceReport} when nothing failed (or `throwOnFail: false`).
 * @throws ConformanceError when a case fails and `throwOnFail` is left at its default —
 *   the report rides along on `error.report`.
 *
 * @example
 * ```ts
 * const report = await runConformanceSuite(reactAdapter, { throwOnFail: false });
 * assert.equal(report.failed, 0, formatConformanceReport(report));
 * ```
 */
export async function runConformanceSuite<V = unknown>(
  adapter: ConformanceAdapter<V>,
  options: ConformanceOptions = {},
): Promise<ConformanceReport> {
  const startedAt = Date.now();
  const id = adapter.id ?? 'adapter';
  const cache = options.cache ?? (adapter.cache as BlazeCache<V> | undefined);

  if (cache === undefined || cache === null || typeof cache !== 'object') {
    const report = finish(
      id,
      [
        {
          name: 'setup',
          status: 'fail' as const,
          detail: 'no cache: the adapter exposes no `cache` and no `options.cache` was supplied',
          error: new Error('[blaze-cache] runConformanceSuite() needs a cache to drive.'),
          durationMs: Date.now() - startedAt,
        },
      ],
      startedAt,
    );
    if (options.throwOnFail ?? true) throw new ConformanceError(report);
    return report;
  }

  runSequence += 1;
  const prefix =
    options.keyPrefix ??
    resolveKey(['conformance', `${Date.now().toString(36)}-${runSequence.toString(36)}`]);

  const created: string[] = [];

  const ctx: CaseContext<V> = {
    adapter,
    cache,
    throttleMs: options.throttleMs ?? 0,
    key(...parts) {
      const full = resolveKey([prefix, ...parts]);
      created.push(full);
      return full;
    },
    adopt(mount, seed) {
      const found = mount.key ?? findKey(cache, seed);
      if (found !== undefined && !created.includes(found)) created.push(found);
      return found;
    },
    deliver(mount, event) {
      if (typeof mount.emit === 'function') mount.emit(event);
      else emitCacheEvent(cache, event);
    },
    bindingListeners() {
      const fromOptions = options.listenerCount?.();
      if (typeof fromOptions === 'number') return fromOptions;
      const fromAdapter = adapter.listenerCount?.();
      return typeof fromAdapter === 'number' ? fromAdapter : undefined;
    },
    tick,
  };

  const results: ConformanceCaseResult[] = [];
  for (const [name, run] of CASES) {
    const caseStartedAt = Date.now();
    try {
      const detail = await run(ctx);
      const result: ConformanceCaseResult = {
        name,
        status: 'pass',
        durationMs: Date.now() - caseStartedAt,
        ...(detail === undefined || detail === '' ? {} : { detail }),
      };
      results.push(result);
      options.onCase?.(result);
    } catch (error) {
      const result: ConformanceCaseResult =
        error instanceof SkipCase
          ? {
              name,
              status: 'skipped',
              detail: error.message,
              durationMs: Date.now() - caseStartedAt,
            }
          : {
              name,
              status: 'fail',
              error,
              durationMs: Date.now() - caseStartedAt,
            };
      results.push(result);
      options.onCase?.(result);
    }
  }

  // Leave the cache exactly as the suite found it.
  try {
    for (const key of created) cache.delete(key);
    clearRestored(cache);
  } catch {
    // Cleanup must never turn a passing run into a failure.
  }

  const report = finish(id, results, startedAt);
  if (!report.ok && (options.throwOnFail ?? true)) throw new ConformanceError(report);
  return report;
}

function finish(id: string, cases: ConformanceCaseResult[], startedAt: number): ConformanceReport {
  const passed = cases.filter((entry) => entry.status === 'pass').length;
  const failed = cases.filter((entry) => entry.status === 'fail').length;
  const skipped = cases.filter((entry) => entry.status === 'skipped').length;
  return {
    id,
    total: cases.length,
    passed,
    failed,
    skipped,
    ok: failed === 0,
    cases,
    durationMs: Date.now() - startedAt,
  };
}

// -------------------------------------------------------------------- probes

// `instrumentCache` lives in `multiplexer.js` — it observes the very listener registry the
// multiplexer owns, and keeping it there lets the multiplexer's own tests use it without
// importing the conformance harness. Re-exported here so `/testing` remains the one-stop
// shop for everything a test needs.
export { emitCacheEvent, instrumentCache, multiplexerStats };
export type { CacheListenerProbe } from './multiplexer.js';
