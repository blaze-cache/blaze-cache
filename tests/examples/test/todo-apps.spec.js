import { expect, test } from '@playwright/test';

import { addTodo, TODO_APPS, urlFor, watchPage } from './apps.js';

/**
 * One flow for every todo-shaped example: it boots against its production build with the
 * seed list rendered, takes a write through the UI, and still shows that write after a
 * reload — the round trip that proves wasm + cache + IndexedDB work in a real browser,
 * not just in the unit suites.
 */
for (const app of TODO_APPS) {
  test.describe(app.name, () => {
    test('boots, writes through the UI, and keeps the write across a reload', async ({ page }) => {
      const errors = watchPage(page);

      await page.goto(urlFor(app.name, app.port));
      await expect(page.getByPlaceholder('new todo')).toBeVisible();
      // The seed list arrives from the fake API (or the local seed) through the cache.
      if (app.seedTotal) {
        await expect(page.getByText(new RegExp(`of ${app.seedTotal} shown`))).toBeVisible();
        await expect(page.getByRole('listitem').first()).toBeVisible();
      } else {
        await expect(page.getByText(app.seed)).toBeVisible();
      }

      const added = `e2e ${app.name} round trip`;
      await addTodo(page, added);

      // Let the IndexedDB write land before the page goes away: persistence writes are
      // debounced, and a reload that races the flush would test the debounce, not IDB.
      await page.waitForTimeout(1_500);
      await page.reload();
      await expect(page.getByText(added)).toBeVisible();

      expect(errors).toEqual([]);
    });
  });
}
