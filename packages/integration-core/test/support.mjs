/**
 * Shared fixtures for `@blaze-cache/integration-core`'s tests.
 *
 * Every suite runs against the **real** wasm cache — a stub would let a broken event
 * payload or a missing `tagsOf` pass unnoticed, and the whole point of this package is
 * that it sits on top of the real thing.
 */
import { readFile } from 'node:fs/promises';

import { createCache } from '@blaze-cache/core';

const wasmBytes = await readFile(
  new URL('../../core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url),
);

/**
 * A cache over the real wasm module, with persistence off (no IndexedDB in Node) — pass
 * `indexes: true` for anything that calls `query()`.
 */
export const makeCache = (options = {}) =>
  createCache({ wasm: wasmBytes, persistence: false, ...options });

/** Lets queued microtasks (and zero-delay timers) run — the multiplexer's coalescing window. */
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh object each call, so `Object.is` comparisons are meaningful. */
export const obj = (value) => ({ value });
