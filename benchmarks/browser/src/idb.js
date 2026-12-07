/**
 * Real-IndexedDB flush/hydration scenarios for the browser harness (0.5.0-beta.2).
 *
 * The shared `../cache/` suite measures **in-memory rows** so its adapter numbers stay
 * comparable across releases; these scenarios deliberately touch the built-in IndexedDB
 * adapter instead. They are labelled separately everywhere — the numbers land in
 * `docs/benchmarks/RESULTS.md` at beta.4, with hardware, adapter and spread.
 *
 * No `node:` imports: this module is bundled into the Vite page and driven by Playwright.
 */
import { createCache } from '@blaze-cache/core';

function elapsed(start) {
  return performance.now() - start;
}

function payload(kind, i) {
  if (kind === 'bytes') return new Uint8Array(256).fill(i % 256);
  return { id: i, name: `entry-${i}`, nested: { active: true, score: i * 1.5 } };
}

/** Median of a sample list, mirroring the Node suite's statistic. */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

/** Total spread of the samples around their median, as a percentage of that median. */
function spreadPercent(values) {
  const middle = median(values);
  if (middle <= 0) return 0;
  return ((Math.max(...values) - Math.min(...values)) / middle) * 100;
}

/** One full pass: flush `records` entries to a fresh database, hydrate a second cache, scan. */
async function runOnce({ records, payloadKind }) {
  // Unique per run: a leftover database from a crash must never make hydration look instant.
  const database = `blaze-bench-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const namespace = 'bench';
  const capacity = Math.max(records, 100);
  const options = {
    database,
    namespace,
    writeMode: 'immediate',
  };

  let writer;
  let reader;
  try {
    writer = await createCache({ capacity, persistence: options });
    const writeStart = performance.now();
    for (let i = 0; i < records; i += 1) writer.set(`key:${i}`, payload(payloadKind, i));
    const writeMs = elapsed(writeStart);
    const flushStart = performance.now();
    await writer.flush();
    const flushMs = elapsed(flushStart);

    const hydrateStart = performance.now();
    reader = await createCache({ capacity, persistence: options });
    const hydrateMs = elapsed(hydrateStart);
    const restored = reader.size();

    const scanStart = performance.now();
    const page = await reader.persistence.scan({}, { limit: 100 });
    const scanMs = elapsed(scanStart);

    return {
      database,
      writeMs,
      flushMs,
      hydrateMs,
      restored,
      scanMs,
      scanned: page.rows.length,
      truncated: page.truncated,
      hasValueInRows: page.rows.some((row) => 'value' in row),
    };
  } finally {
    await writer?.dispose();
    await reader?.dispose();
    // Leave no benchmark data behind: a second run must start from an empty database.
    const request = indexedDB.deleteDatabase(database);
    await new Promise((resolve) => {
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }
}

/**
 * Runs the real-IDB scenario `samples` times (each against its own fresh database) and
 * reports the **median** per metric with the same `(max − min) / median` spread the Node
 * suite publishes — a single flush timing tells you nothing about whether it is stable.
 *
 * Every pass must agree on `restored`/`truncated` and none may find a value inside a scan
 * row; a pass that disagrees would make the median meaningless, so it fails loudly instead.
 */
export async function runIdbScenario({ records = 1000, payloadKind = 'object', samples = 7 } = {}) {
  const count = Number.isFinite(records) ? Math.max(1, Math.floor(records)) : 1000;
  const kind = payloadKind === 'bytes' ? 'bytes' : 'object';
  const runs = Math.max(1, Math.floor(Number(samples) || 1));

  const passes = [];
  for (let i = 0; i < runs; i += 1) {
    passes.push(await runOnce({ records: count, payloadKind: kind }));
  }
  const first = passes[0];
  for (const pass of passes) {
    if (pass.restored !== first.restored || pass.truncated !== first.truncated) {
      throw new Error(
        'real-IDB passes disagreed on restored/truncated — the median is meaningless',
      );
    }
    if (pass.hasValueInRows)
      throw new Error('a scan row carried a value — metadata-only contract broken');
  }

  const pick = (key) => passes.map((pass) => pass[key]);
  const metric = (key) => ({
    ms: median(pick(key)),
    spread: spreadPercent(pick(key)),
  });

  return {
    idb: true,
    adapter: 'indexeddb',
    label: 'real IndexedDB (not comparable with in-memory rows)',
    records: count,
    payloadKind: kind,
    samples: runs,
    writeMs: metric('writeMs').ms,
    flushMs: metric('flushMs').ms,
    hydrateMs: metric('hydrateMs').ms,
    scanMs: metric('scanMs').ms,
    spread: {
      write: metric('writeMs').spread,
      flush: metric('flushMs').spread,
      hydrate: metric('hydrateMs').spread,
      scan: metric('scanMs').spread,
    },
    restored: first.restored,
    scanned: first.scanned,
    truncated: first.truncated,
    hasValueInRows: passes.some((pass) => pass.hasValueInRows),
  };
}
