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

/** Flushes `records` entries to a fresh database, hydrates a second cache, scans a page. */
export async function runIdbScenario({ records = 1000, payloadKind = 'object' } = {}) {
  const count = Number.isFinite(records) ? Math.max(1, Math.floor(records)) : 1000;
  const kind = payloadKind === 'bytes' ? 'bytes' : 'object';
  // Unique per run: a leftover database from a crash must never make hydration look instant.
  const database = `blaze-bench-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const namespace = 'bench';
  const capacity = Math.max(count, 100);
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
    for (let i = 0; i < count; i += 1) writer.set(`key:${i}`, payload(kind, i));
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
      idb: true,
      adapter: 'indexeddb',
      label: 'real IndexedDB (not comparable with in-memory rows)',
      records: count,
      payloadKind: kind,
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
