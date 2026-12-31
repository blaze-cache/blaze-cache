import { defineConfig, devices } from '@playwright/test';

/**
 * The examples-in-Chromium suite (0.6.0 roadmap, Stage 6 browser gate).
 *
 * Every example is built with its own `build` script (typecheck + `vite build`) and served
 * through `vite preview`, so the specs run against a real production bundle and the real
 * `.wasm` asset — not the dev server. The fake-API examples register their middleware with
 * `configurePreviewServer`, so `/api/*` answers under preview too.
 *
 * Chromium only: the gate is "all examples in Chromium"; the SSR/hydration parity subset
 * that runs in Firefox and WebKit lives in `tests/browser` and the two example e2e suites.
 * The suite is excluded from the local pre-push gauntlet (real browsers) like
 * `blaze-cache-browser-tests`; CI runs the authoritative matrix.
 */
const EXAMPLES = [
  ['core', 4181],
  ['axios', 4182],
  ['fetch', 4183],
  ['ky', 4184],
  ['ofetch', 4185],
  ['react-query', 4186],
  ['swr', 4187],
  ['react', 4188],
  ['solid', 4189],
];

export default defineConfig({
  testDir: './test',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // The `github` reporter annotates failures inline on the PR; no report artifact to upload.
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { trace: 'on-first-retry' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: EXAMPLES.map(([name, port]) => ({
    command:
      `pnpm --filter blaze-cache-example-${name} build && ` +
      // `--host 127.0.0.1`: vite preview binds `localhost` as IPv6-only on macOS, while
      // the url below polls IPv4 — without it the server "starts" but never answers.
      `pnpm --filter blaze-cache-example-${name} exec vite preview --host 127.0.0.1 ` +
      `--port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  })),
});
