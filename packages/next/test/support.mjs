/**
 * Shared fixtures for `@blaze-cache/next`'s tests.
 *
 * The suite runs in `node:test` under a happy-dom window — plain `node:test` cannot mount
 * React — and against the **real** wasm cache, exactly like the react binding's suites: a
 * stub would let a missed event, a leaked subscription or a broken swap pass unnoticed,
 * and this package is nothing *but* the swap.
 */
import { readFile } from 'node:fs/promises';

import { Window } from 'happy-dom';
import { Component, act } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';

import { createCache } from '@blaze-cache/core';

// --------------------------------------------------------------- DOM environment

const window = new Window({ url: 'https://blaze-cache.test/' });

// Copy the window's own globals that Node does not already provide (Node's `Event`,
// `performance`, `setTimeout` & co. win: they are the ones `node:test` itself uses).
for (const key of Object.getOwnPropertyNames(window)) {
  if (key === 'window' || key === 'globalThis') continue;
  if (key in globalThis) continue;
  let value;
  try {
    value = window[key];
  } catch {
    continue;
  }
  if (value === undefined) continue;
  try {
    globalThis[key] = value;
  } catch {
    // Read-only global — nothing we need is one.
  }
}
globalThis.window = window;
globalThis.document = window.document;

// React refuses to `act` without it.
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// ------------------------------------------------------------------- fixtures

const wasmBytes = await readFile(
  new URL('../../core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url),
);

/** The raw wasm module — for tests that hand options to `createCache` themselves. */
export { wasmBytes };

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

// ------------------------------------------------------------------- mounting

function handle(root, container) {
  return {
    container,
    text: () => container.textContent,
    html: () => container.innerHTML,
    async rerender(ui) {
      await act(async () => {
        root.render(ui);
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** Renders `ui` into a fresh container inside `act`, so every effect and store write lands. */
export async function render(ui) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
  });
  return handle(root, container);
}

/** Hydrates server-rendered `html` — the pass that exercises `getServerSnapshot`. */
export async function hydrate(ui, html) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  container.innerHTML = html;
  const root = hydrateRoot(container, ui);
  await act(async () => {});
  return handle(root, container);
}

/**
 * An error boundary that hands its error to `capture` and then renders nothing —
 * re-rendering the children would just throw again forever.
 */
export function makeBoundary(capture) {
  return class ErrorBoundary extends Component {
    state = { failed: false };

    static getDerivedStateFromError(error) {
      capture.error = error;
      return { failed: true };
    }

    render() {
      return this.state.failed ? null : this.props.children;
    }
  };
}

/**
 * Runs `run` with `console.error` captured instead of printed, returning everything it
 * saw — for asserting React's hydration warnings (or their absence) without spamming the
 * test log.
 */
export async function captureConsoleErrors(run) {
  const original = console.error;
  const captured = [];
  console.error = (...args) => {
    captured.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
  };
  try {
    await run(captured);
  } finally {
    console.error = original;
  }
  return captured;
}
