import { defineConfig, devices } from '@playwright/test'

/**
 * The SSR/hydration parity harness for the Next example (0.6.0 roadmap, Stage 2 item 5).
 *
 * Chromium only — the harness rule from the roadmap is that every example runs in
 * Chromium and only the SSR/hydration-parity subset graduates to all three engines;
 * this suite is the parity subset's home in the examples, and the devtools browser
 * suites (tests/browser) are where the three-engine matrix lives.
 *
 * The webServer is a **production** `next start`: parity means the built server
 * rendering, not the dev server's. Build first —
 *
 *   pnpm --filter blaze-cache-example-next build   # next build + the server-bundle check
 *   pnpm --filter blaze-cache-example-next test:e2e
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // The `github` reporter annotates failures inline on the PR; no artifact to upload.
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { trace: 'on-first-retry', baseURL: 'http://127.0.0.1:3111' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'next start -p 3111',
    url: 'http://127.0.0.1:3111',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
})
