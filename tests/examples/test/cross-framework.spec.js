import { expect, test } from '@playwright/test';

import { urlFor, watchPage } from './apps.js';

/**
 * The Stage 6 gate's "cross-framework records sharing one cache" row: React and Vue
 * mounted over the *same* `@blaze-cache/core` instance in one page. Node already runs
 * six integrations on one cache (`shared-cache.test.mjs`); this is the cross-*framework*
 * half — live cross-updates through one multiplexer, coexisting records, and the
 * zero-listeners teardown once both trees unmount.
 */
test('react and vue share one cache: live updates, coexisting records, clean unmount', async ({
  page,
}) => {
  const errors = watchPage(page);

  await page.goto(urlFor('harness', 4190));

  // Both frames mount; neither key exists yet.
  await expect(page.getByTestId('react-note')).toHaveText('—');
  await expect(page.getByTestId('vue-note')).toHaveText('—');

  // React writes → Vue's subscription receives it live, no reload.
  await page.getByTestId('react-write').click();
  await expect(page.getByTestId('react-note')).toHaveText('hello from react');
  await expect(page.getByTestId('vue-note')).toHaveText('hello from react');

  // Vue writes → React receives it live.
  await page.getByTestId('vue-write').click();
  await expect(page.getByTestId('react-note')).toHaveText('hello from vue');
  await expect(page.getByTestId('vue-note')).toHaveText('hello from vue');

  // Both frames' owned records coexist in the one cache — neither write clobbered
  // the other, which is the isolation half of the shared-store contract.
  const owned = await page.evaluate(() => ({
    react: window.__harness.get('shared:react-owned'),
    vue: window.__harness.get('shared:vue-owned'),
  }));
  expect(owned.react).toBe('written by react');
  expect(owned.vue).toBe('written by vue');

  // While mounted: live subscriptions through the shared multiplexer.
  const mounted = await page.evaluate(() => window.__harness.stats());
  expect(mounted.views).toBeGreaterThan(0);
  expect(mounted.attached).toBe(true);

  // Unmount both trees → the shared cache holds zero listeners again. A view left
  // behind would keep the multiplexer attached and fire against nothing — the leak
  // the conformance suites assert in Node, here across two frameworks in a browser.
  await page.evaluate(() => {
    window.__harness.unmountReact();
    window.__harness.unmountVue();
  });
  await expect.poll(() => page.evaluate(() => window.__harness.stats().views)).toBe(0);
  const after = await page.evaluate(() => window.__harness.stats());
  expect(after.attached).toBe(false);

  expect(errors).toEqual([]);
});
