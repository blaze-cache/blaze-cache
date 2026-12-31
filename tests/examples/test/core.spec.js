import { expect, test } from '@playwright/test';

import { urlFor, watchPage } from './apps.js';

/**
 * The core playground (no fake API — a pure local round trip): write an entry through
 * the editor, see it in the entries table, reload, and the IndexedDB namespace brings it
 * back. This is the gate's "real `.wasm` against built artifacts" row in its simplest
 * form.
 */
test('core playground: set an entry, reload, it comes back from IndexedDB', async ({ page }) => {
  const errors = watchPage(page);

  await page.goto(urlFor('core', 4181));
  await expect(page.getByRole('heading', { name: /core playground/ })).toBeVisible();

  await page.getByLabel('key', { exact: true }).fill('e2e-key');
  await page.getByLabel('value', { exact: true }).fill('e2e value from playwright');
  await page.getByRole('button', { name: 'Set', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'e2e-key', exact: true })).toBeVisible();
  await expect(page.getByText('e2e value from playwright')).toBeVisible();

  await page.waitForTimeout(1_500);
  await page.reload();
  await expect(page.getByRole('heading', { name: /core playground/ })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'e2e-key', exact: true })).toBeVisible();

  expect(errors).toEqual([]);
});
