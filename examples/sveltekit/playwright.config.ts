import { defineConfig, devices } from '@playwright/test'

/**
 * The SSR parity harness for the SvelteKit example (0.6.0 roadmap, Stage 4 item 3).
 *
 * Chromium only — the harness rule from the roadmap is that every example runs in
 * Chromium and only the SSR/hydration-parity subset graduates to all three engines;
 * this suite is that subset's home here, and the devtools browser suites
 * (tests/browser) are where the three-engine matrix lives.
 *
 * The webServer is a **production** `node build` (adapter-node output): parity means
 * the built server rendering, not the dev server's. Build first —
 *
 *   pnpm --filter blaze-cache-example-sveltekit build    # vite build + the server-bundle check
 *   pnpm --filter blaze-cache-example-sveltekit test:e2e
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // The `github` reporter annotates failures inline on the PR; no artifact to upload.
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { trace: 'on-first-retry', baseURL: 'http://127.0.0.1:3112' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node build',
    url: 'http://127.0.0.1:3112',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: { PORT: '3112', HOST: '127.0.0.1', ORIGIN: 'http://127.0.0.1:3112' },
  },
})
