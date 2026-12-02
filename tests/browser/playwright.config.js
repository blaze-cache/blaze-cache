import { defineConfig, devices } from '@playwright/test';

/**
 * The devtools browser suites (0.5.0-beta.3 item 5).
 *
 * Harness rule from the roadmap: every example runs in Chromium; only the SSR/hydration-
 * parity subset runs in all three engines. These suites split the same way — the render
 * and action surface (`panel`, `actions`) runs in Chromium, Firefox and WebKit, where
 * engines actually diverge (dialogs, IndexedDB, forms), while two-tab aggregation and the
 * production gate stay Chromium-only: BroadcastChannel behaviour is engine-identical and
 * the PROD suite doubles as a bundling smoke test of its own.
 *
 * Two webServers: the dev harness on 5173 (dev `PROD` false → the automatic gate is on)
 * and the `vite build` output previewed on 4173 (a real production bundle). The build
 * needs the workspace packages built first — `pnpm build` in CI, the topological
 * `pnpm -r test` locally.
 */
export default defineConfig({
  testDir: './test',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // The `github` reporter annotates failures inline on the PR; no report artifact to upload.
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { trace: 'on-first-retry' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'firefox',
      testMatch: /(panel|actions)\.spec\.js/,
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      testMatch: /(panel|actions)\.spec\.js/,
      use: { ...devices['Desktop Safari'] },
    },
  ],
  webServer: [
    {
      command: 'vite --port 5173',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'vite build && vite preview --port 4173',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
