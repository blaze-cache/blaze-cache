/**
 * Production auto-disable: the real `vite build` output, not a dev flag.
 *
 * `isDevtoolsEnabled()` defaults to `import.meta.env.PROD !== true`, so the dev server
 * (PROD false) renders the panel — the other suites depend on that — while a production
 * bundle renders nothing. This suite runs against the preview server on 4173, which
 * serves `vite build`'s output: `PROD` is true, `DEV` is false, the same transform a
 * real deployment gets.
 *
 * The harness leaves the automatic gate alone when the `enabled` query param is absent,
 * so `/?open=1` proves the gate fires, and `/?enabled=true` proves the documented escape
 * hatch still opts in.
 *
 * Chromium-only: a bundling/flag assertion, no engine-divergent surface.
 */
import { expect, test } from '@playwright/test';

const PROD = 'http://127.0.0.1:4173';

test('a production bundle renders no panel by default', async ({ page }) => {
  await page.goto(`${PROD}/?open=1`);
  await page.waitForFunction(() => window.__harness?.ready === true);

  await expect(page.getByRole('button', { name: 'Toggle Blaze Cache devtools' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Blaze Cache devtools' })).toHaveCount(0);
});

test('the explicit enabled=true escape hatch opts in even in a production bundle', async ({
  page,
}) => {
  await page.goto(`${PROD}/?enabled=true&open=1`);
  await page.waitForFunction(() => window.__harness?.ready === true);

  await expect(page.getByRole('button', { name: 'Toggle Blaze Cache devtools' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Blaze Cache devtools' })).toBeVisible();
  // The real panel, not a stub: it reads the seeded cache.
  await expect(
    page
      .getByRole('region', { name: 'Blaze Cache devtools' })
      .locator('.blaze-devtools__card')
      .filter({ hasText: 'size / capacity' }),
  ).toContainText('2 / 64');
});
