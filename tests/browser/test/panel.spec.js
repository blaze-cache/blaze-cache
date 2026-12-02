/**
 * Panel render: what a user sees over a real cache — the toggle and four sections, the
 * seeded entries with redaction applied, the inspector summary behind an explicit click,
 * the feed, and the two gate-adjacent renders (cross-tab section on, `enabled: false`).
 *
 * Runs in Chromium, Firefox and WebKit (the harness rule's three-engine subset).
 */
import { expect, test } from '@playwright/test';

const DEV = 'http://127.0.0.1:5173';

const panelOf = (page) => page.getByRole('region', { name: 'Blaze Cache devtools' });

test('renders the toggle, the four sections and the overview of a real cache', async ({ page }) => {
  await page.goto(`${DEV}/`);

  const toggle = page.getByRole('button', { name: 'Toggle Blaze Cache devtools' });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true'); // defaultOpen

  const panel = panelOf(page);
  await expect(
    panel.getByRole('tablist', { name: 'devtools sections' }).getByRole('tab'),
  ).toHaveText(['overview', 'entries', 'events', 'persistence']);

  // The overview reads the seeded cache: 2 entries in a capacity-64 cache.
  await expect(
    panel.locator('.blaze-devtools__card').filter({ hasText: 'size / capacity' }),
  ).toContainText('2 / 64');

  // Without ?ns the cross-tab section is absent — the zero-cost single-tab default.
  await expect(panel.getByRole('list', { name: 'open tabs' })).toHaveCount(0);
});

test('a namespace opens the cross-tab section with this tab listed', async ({ page }) => {
  await page.goto(`${DEV}/?ns=panel-render`);

  const panel = panelOf(page);
  const tabs = panel.getByRole('list', { name: 'open tabs' });
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole('button', { name: 'This tab · viewing' })).toBeVisible();
  // Local caches are announced as metadata only.
  await expect(tabs).not.toContainText('no caches');
});

test('the entries table redacts matching keys and the inspector reads a summary', async ({
  page,
}) => {
  await page.goto(`${DEV}/`);
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: 'entries' }).click();
  const table = panel.getByRole('table', { name: 'cache entries' });

  await expect(table.getByRole('button', { name: 'user:42', exact: true })).toBeVisible();

  // `auth:token` matches the redaction deny-list: no raw key, no per-key actions.
  const redactedRow = table.locator('tr', { hasText: '[redacted]' });
  await expect(redactedRow).toBeVisible();
  await expect(redactedRow.getByText('redacted', { exact: true })).toBeVisible();
  await expect(redactedRow.getByRole('button', { name: 'edit' })).toHaveCount(0);

  // Selecting a row runs the summary action into the inspector — never the raw value.
  await table.getByRole('button', { name: 'user:42', exact: true }).click();
  await expect(panel.locator('[aria-label="value inspector"]')).toContainText('Ada');

  // "edit" prefills from the raw read — the one explicit raw-value path in the panel.
  await table.locator('tr', { hasText: 'user:42' }).getByRole('button', { name: 'edit' }).click();
  await expect(page.locator('textarea[name="value"]')).toHaveValue(/Ada/);
});

test('the feed records the seeded events with their keys', async ({ page }) => {
  await page.goto(`${DEV}/`);
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: 'events' }).click();

  const feed = panel.getByRole('list', { name: 'cache events' });
  await expect(feed).toContainText('user:42'); // the seeded hit carries its key
  // The type filter is built from what was actually recorded.
  await expect(panel.getByRole('option', { name: 'hit', exact: true })).toHaveCount(1);
});

test('the persistence tab reports a disabled adapter when none is configured', async ({ page }) => {
  await page.goto(`${DEV}/`);
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: 'persistence' }).click();
  // No adapter attached → persistence.stats() is present but disabled.
  await expect(panel.locator('.blaze-devtools__card').filter({ hasText: 'enabled' })).toContainText(
    'false',
  );
  await expect(panel.getByRole('button', { name: 'Flush' })).toBeVisible();
});

test('persistence=1 renders storage stats and the storage actions', async ({ page }) => {
  await page.goto(`${DEV}/?persistence=1&ns=panel-persist`);
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: 'persistence' }).click();

  await expect(panel.locator('.blaze-devtools__card').filter({ hasText: 'flushes' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Flush' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Hydrate' })).toBeVisible();
  await expect(panel.locator('input[name="generation"]')).toBeVisible();
});

test('an explicit enabled=false hides the panel even in dev', async ({ page }) => {
  await page.goto(`${DEV}/?enabled=false`);
  await expect(page.getByRole('button', { name: 'Toggle Blaze Cache devtools' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Blaze Cache devtools' })).toHaveCount(0);
  // The page itself still works: the cache exists, only the panel renders nothing.
  expect(await page.evaluate(() => window.__harness.ready)).toBe(true);
});
