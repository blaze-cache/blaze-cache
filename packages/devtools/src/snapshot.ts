/** On-demand, bounded snapshot builder. Never runs on the cache's hot path. */
import { isRedactedKey, redactKey } from '@blaze-cache/core/shared';

import { createEnvelope } from './protocol.js';
import { summarize } from './summarizer.js';
import type {
  DevtoolsCacheLike,
  DevtoolsSnapshot,
  DevtoolsValueMode,
  IdleScheduler,
  IdleSnapshotControl,
  SnapshotEntry,
  SnapshotOptions,
} from './types.js';

export interface BuildSnapshotContext {
  cacheId: string;
  clientId: string;
  label?: string;
  redactKeys?: readonly RegExp[];
  valueMode?: DevtoolsValueMode;
  tabId?: string;
}

/**
 * Hard caps for one idle slice: neither the row count nor the elapsed time may be
 * exceeded, so a slice of summarization work stays bounded no matter how large a single
 * value turns out to be.
 */
const IDLE_SLICE_ROWS = 64;
const IDLE_SLICE_MS = 4;

/** Approximate serialized size of a summary, used only for the payload byte cap. */
function summaryBytes(summary: unknown): number {
  try {
    return JSON.stringify(summary)?.length ?? 0;
  } catch {
    return 64;
  }
}

type SnapshotRow = { key: string; ttlMs: number | null; tags: string[] };

/**
 * Reads at most `maxEntries` rows. `query()` exists on every `BlazeCache`, but throws when
 * the cache was created without `indexes: true` — method presence is *not* an index check.
 * Prefer the indexed read, then the explicit bounded full scan, then a plain `entries()`
 * slice for cache-like objects that implement no query at all.
 */
function readRows(
  cache: DevtoolsCacheLike,
  maxEntries: number,
): {
  rows: SnapshotRow[];
  totalEntries: number | undefined;
} {
  const fromEntries = () => {
    const all = cache.entries();
    return {
      rows: all.slice(0, maxEntries).map((entry) => ({
        key: entry.key,
        ttlMs: entry.ttlMs,
        tags: entry.tags,
      })),
      totalEntries: all.length,
    };
  };
  const fromPage = (page: { items: SnapshotRow[]; total?: number }) => ({
    rows: page.items.map((item) => ({ key: item.key, ttlMs: item.ttlMs, tags: item.tags })),
    totalEntries: page.total,
  });

  if (typeof cache.query !== 'function') return fromEntries();
  try {
    // `withTotal` would make the indexed query walk *every* match just to build a count
    // the snapshot cannot use: an unfiltered page has exactly `size()` rows in total.
    // A cache-like that reports its own total without being asked is still believed.
    const page = cache.query({ limit: maxEntries });
    return { ...fromPage(page), totalEntries: page.total ?? cache.size() };
  } catch {
    // `query()` is always defined; the setup error means indexes are off.
  }
  try {
    // Full scan is bounded by `limit` and runs only on this on-demand path. `size()`
    // supplies the total without asking the scan to materialise every match.
    const page = cache.query({ limit: maxEntries, fullScan: true });
    return { ...fromPage(page), totalEntries: cache.size() };
  } catch {
    return fromEntries();
  }
}

/** Resumable ledger of one build: rows are summarized into `entries` in bounded slices. */
interface SnapshotWork {
  rows: SnapshotRow[];
  totalEntries: number | undefined;
  maxValueBytes: number;
  mode: DevtoolsValueMode;
  entries: SnapshotEntry[];
  bytes: number;
  truncatedBytes: boolean;
  /** Index of the next row to summarize. */
  index: number;
  /** `true` once every row is summarized or the byte cap stopped the loop. */
  done: boolean;
}

/** Reads the rows and opens the ledger — the shared setup of both builders. */
function prepareWork(
  cache: DevtoolsCacheLike,
  context: BuildSnapshotContext,
  options: SnapshotOptions,
): SnapshotWork {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 100));
  const maxValueBytes = Math.max(1, Math.floor(options.maxValueBytes ?? 64 * 1024));
  const mode = options.valueMode ?? context.valueMode ?? 'summary';

  // A paged consumer reads rows straight from `scan()`. Asking for a snapshot row here
  // would defeat the point: `entries()` materialises the whole cache before we slice it.
  // `size()` is the O(1) total the overview card needs.
  const { rows, totalEntries } =
    options.noEntries === true
      ? { rows: [] as SnapshotRow[], totalEntries: cache.size() }
      : readRows(cache, maxEntries);

  return {
    rows,
    totalEntries,
    maxValueBytes,
    mode,
    entries: [],
    bytes: 0,
    truncatedBytes: false,
    index: 0,
    done: false,
  };
}

/**
 * Summarizes at most `maxRows` rows, stopping early when `maxMs` of work elapses or the
 * byte cap fills. Returns `true` when nothing is left to summarize.
 */
function advance(
  cache: DevtoolsCacheLike,
  context: BuildSnapshotContext,
  work: SnapshotWork,
  maxRows: number,
  maxMs: number,
): boolean {
  const deadline =
    maxMs === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : performance.now() + maxMs;
  let processed = 0;
  while (!work.done && work.index < work.rows.length && processed < maxRows) {
    const row = work.rows[work.index];
    if (row === undefined) break; // bounds-checked above; keeps noUncheckedIndexedAccess honest
    work.index += 1;
    processed += 1;

    const sensitive = isRedactedKey(row.key, context.redactKeys);
    let value;
    if (sensitive) {
      value = { kind: 'redacted' as const };
    } else {
      let raw: unknown;
      try {
        raw = typeof cache.peek === 'function' ? cache.peek(row.key) : cache.entry(row.key)?.value;
      } catch {
        raw = undefined;
      }
      value = summarize(raw, { valueMode: work.mode, redactKeys: context.redactKeys });
    }
    const cost = summaryBytes(value);
    if (work.bytes + cost > work.maxValueBytes) {
      work.truncatedBytes = true;
      work.done = true;
      break;
    }
    work.bytes += cost;
    work.entries.push({
      key: redactKey(row.key, context.redactKeys),
      ttlMs: row.ttlMs,
      tags: sensitive ? [] : row.tags,
      value,
    });
    if (deadline !== Number.POSITIVE_INFINITY && performance.now() >= deadline) break;
  }
  if (work.index >= work.rows.length) work.done = true;
  return work.done;
}

/** Redacts the persistence stats and assembles the versioned envelope from the ledger. */
function assemble(
  cache: DevtoolsCacheLike,
  context: BuildSnapshotContext,
  work: SnapshotWork,
): DevtoolsSnapshot {
  let persistence = null;
  try {
    persistence = cache.persistence?.stats() ?? null;
  } catch {
    // A broken adapter must not take the snapshot down with it.
  }
  if (persistence) {
    // A snapshot exists to be exported, so two fields never leave here as-is: the
    // generation is a session/account token, and `lastError` can carry request URLs or
    // driver messages. Redact only what is actually present (a stats double without the
    // fields keeps them absent). Spread rather than mutate — `stats()` is live state.
    persistence = {
      ...persistence,
      generation:
        typeof persistence.generation === 'string' && persistence.generation !== ''
          ? '[redacted]'
          : persistence.generation,
      lastError:
        persistence.lastError === null || persistence.lastError === undefined
          ? persistence.lastError
          : '[redacted]',
    };
  }

  return createEnvelope(
    context.clientId,
    context.cacheId,
    'snapshot',
    {
      ...(context.label === undefined ? {} : { label: context.label }),
      stats: cache.stats(),
      size: cache.size(),
      capacity: cache.capacity(),
      totalEntries: work.totalEntries,
      entries: work.entries,
      truncated: {
        entries: work.totalEntries !== undefined && work.totalEntries > work.entries.length,
        bytes: work.truncatedBytes,
      },
      persistence,
    },
    context.tabId,
  );
}

/**
 * Builds a versioned snapshot message. Uses the cache's bounded `query()` when available
 * (the 0.5.0 query track), so the devtools panel never builds a 100k-row array; caches
 * without indexes use a bounded full scan instead.
 */
export function buildSnapshot(
  cache: DevtoolsCacheLike,
  context: BuildSnapshotContext,
  options: SnapshotOptions = {},
): DevtoolsSnapshot {
  const work = prepareWork(cache, context, options);
  advance(cache, context, work, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
  return assemble(cache, context, work);
}

/**
 * The default slice scheduler: `requestIdleCallback` where the browser has it, else a
 * `setTimeout(0)` turn (workers, jsdom, Node). The `timeout` keeps a saturated main
 * thread from starving the build entirely.
 */
export function defaultIdleScheduler(task: () => void): void {
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => task(), { timeout: 200 });
  } else {
    setTimeout(task, 0);
  }
}

/**
 * The idle-sliced twin of {@link buildSnapshot}: the same envelope, produced in bounded
 * slices so inspecting a large cache never blocks input. The first slice runs
 * synchronously — a small cache finishes without ever waiting for idle time — and the
 * rest go through `control.scheduler`. Resolves `null` when `control.aborted()` reports
 * true between slices, so a caller whose state moved on discards the build instead of
 * rendering superseded work.
 */
export async function buildSnapshotAsync(
  cache: DevtoolsCacheLike,
  context: BuildSnapshotContext,
  options: SnapshotOptions = {},
  control: IdleSnapshotControl = {},
): Promise<DevtoolsSnapshot | null> {
  const work = prepareWork(cache, context, options);
  const scheduler = control.scheduler ?? defaultIdleScheduler;
  const aborted = control.aborted ?? ((): boolean => false);
  const sliceRows = Math.max(1, Math.floor(control.sliceRows ?? IDLE_SLICE_ROWS));
  const sliceMs = Math.max(0.1, control.sliceMs ?? IDLE_SLICE_MS);

  if (aborted()) return null;
  advance(cache, context, work, sliceRows, sliceMs); // the synchronous first slice
  while (!work.done) {
    if (aborted()) return null;
    await new Promise<void>((resolve) => scheduler(resolve));
    if (aborted()) return null;
    advance(cache, context, work, sliceRows, sliceMs);
  }
  return assemble(cache, context, work);
}
