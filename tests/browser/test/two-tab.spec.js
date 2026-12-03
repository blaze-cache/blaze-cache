/**
 * Cross-tab aggregation over the real panel: two pages, one browser context, one
 * namespace — the same shape a user has when two tabs of one origin are open.
 *
 * Covers the four propagation behaviors the roadmap calls out: `hello`/`tab-state`
 * (a remote tab appears with a summary, never a value), `bye` (it disappears on close),
 * the `maxTabs` cap (overflow counted, never queued), a targeted action (the addressed
 * tab mutates, the sender does not), and HLC stale-drop (an addressed action behind the
 * receiver's clock is ignored).
 *
 * Chromium-only: BroadcastChannel is engine-identical, and this suite leans on
 * `waitForFunction` polling rather than engine-divergent timing.
 */
import { expect, test } from '@playwright/test';

const DEV = 'http://127.0.0.1:5173';
const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const panelOf = (page) => page.getByRole('region', { name: 'Blaze Cache devtools' });
const url = (ns, extra = '') => `${DEV}/?ns=${ns}${extra}`;

async function openPair(context, ns, extraA = '', extraB = '') {
  const [a, b] = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all([a.goto(url(ns, extraA)), b.goto(url(ns, extraB))]);
  await Promise.all([
    a.waitForFunction(() => window.__harness?.ready === true),
    b.waitForFunction(() => window.__harness?.ready === true),
  ]);
  return [a, b];
}

test('hello and tab-state propagate; bye removes the tab on close', async ({ context }) => {
  const ns = unique('hello');
  const [a, b] = await openPair(context, ns);

  // Each tab hears the other. "This tab" is always present; a second list item means a peer.
  await expect.poll(() => panelOf(a).getByRole('listitem').count()).toBeGreaterThanOrEqual(2);
  await expect.poll(() => panelOf(b).getByRole('listitem').count()).toBeGreaterThanOrEqual(2);

  // The remote entry carries the sender's tab id and (once refreshed) its bounded summary.
  const tabIdB = await b.evaluate(() => window.__harness.tabId);
  await expect(panelOf(a)).toContainText(tabIdB.slice(0, 12));
  await expect
    .poll(() => panelOf(a).getByRole('list', { name: 'open tabs' }).textContent())
    .toContain('2/64 entries');

  // Summary only: a raw cache value never crosses the channel or lands in the DOM.
  await expect(panelOf(a).locator('[aria-label="value inspector"]')).toHaveCount(0);
  await expect(panelOf(a)).not.toContainText('super-secret-token-value');

  // bye: closing the page fires `pagehide` → `close()` → `bye`.
  await b.close({ runBeforeUnload: true });
  await expect.poll(() => panelOf(a).getByRole('listitem').count()).toBe(1);
  await expect(panelOf(a)).not.toContainText(tabIdB.slice(0, 12));
});

test('a maxTabs cap counts overflow but never queues it', async ({ context }) => {
  const ns = unique('cap');
  // A tracks at most 1 remote tab. B fills the slot; C must become overflow, not a row.
  const [a, b] = await openPair(context, ns, '&maxTabs=1');
  await expect.poll(() => panelOf(a).getByRole('listitem').count()).toBe(2); // This tab + B

  const c = await context.newPage();
  await c.goto(url(ns));
  await c.waitForFunction(() => window.__harness?.ready === true);
  const tabIdC = await c.evaluate(() => window.__harness.tabId);

  // C is counted as overflow (a third li: the "N more tabs" note), never as a tab row.
  await expect(panelOf(a)).toContainText('1 more tab not shown (maxTabs cap)');
  await expect(panelOf(a)).not.toContainText(tabIdC.slice(0, 12));
  // Only "This tab" + B are actual tab rows; the overflow note is the extra li.
  await expect(panelOf(a).getByRole('list', { name: 'open tabs' }).getByRole('button')).toHaveCount(
    2,
  );

  await c.close();
});

test('a targeted action mutates the addressed tab, not the sender', async ({ context }) => {
  const ns = unique('target');
  const [a, b] = await openPair(context, ns);

  const tabIdB = await b.evaluate(() => window.__harness.tabId);
  await expect(panelOf(a)).toContainText(tabIdB.slice(0, 12));

  // Inspect B from A. Selecting a remote tab clears the local row selection and shows
  // B's summary in A's table.
  await panelOf(a)
    .getByRole('list', { name: 'open tabs' })
    .getByRole('button', { name: new RegExp(tabIdB.slice(0, 12)) })
    .click();
  await panelOf(a).getByRole('tab', { name: 'entries' }).click();
  await expect(
    panelOf(a).getByRole('table', { name: 'cache entries' }).getByRole('button', {
      name: 'user:42',
      exact: true,
    }),
  ).toBeVisible();

  // The form submits through the remote action proxy with `targetTab = B`.
  await panelOf(a).locator('input[name="key"]').fill('remote:key');
  await panelOf(a).locator('textarea[name="value"]').fill('"written from A"');
  await panelOf(a).getByRole('button', { name: 'Set', exact: true }).click();

  await expect
    .poll(() => b.evaluate(() => window.__harness.cache.get('remote:key')))
    .toBe('written from A');
  expect(await a.evaluate(() => window.__harness.cache.get('remote:key'))).toBeUndefined();
});

test('an addressed action with a stale stamp is dropped', async ({ context }) => {
  const ns = unique('stale');
  const [a, b] = await openPair(context, ns);
  const tabIdB = await b.evaluate(() => window.__harness.tabId);

  // Advance B's devtools HLC by delivering a high-stamped action it accepts. The network
  // observes the stamp before dispatching, so B's clock moves forward; the action itself is
  // harmless (resetStats on the seeded cache). Local cache writes do NOT tick the devtools
  // HLC — only postAction/received stamped actions do.
  await a.evaluate((targetTab) => {
    const { postRaw, DEVTOOLS_PROTOCOL, tabId } = window.__harness;
    postRaw({
      protocol: DEVTOOLS_PROTOCOL,
      tabId,
      clientId: tabId,
      cacheId: '',
      ts: Date.now(),
      kind: 'action',
      targetTab,
      stamp: { p: Date.now() + 60_000, l: 0, c: tabId, s: 1 },
      payload: { method: 'resetStats', args: [] },
    });
  }, tabIdB);
  // Wait until B has observed the high stamp (resetStats ran).
  await expect.poll(() => b.evaluate(() => window.__harness.cache.stats().hits)).toBe(0);

  // Now send an addressed action stamped far behind B's clock — it must be dropped.
  await a.evaluate((targetTab) => {
    const { postRaw, DEVTOOLS_PROTOCOL, tabId } = window.__harness;
    postRaw({
      protocol: DEVTOOLS_PROTOCOL,
      tabId,
      clientId: tabId,
      cacheId: '',
      ts: Date.now(),
      kind: 'action',
      targetTab,
      stamp: { p: 1, l: 0, c: tabId, s: 1 },
      payload: { method: 'set', args: ['stale:key', '"should not land"', { parse: 'json' }] },
    });
  }, tabIdB);

  // Delivery fence instead of a sleep: a second, validly-stamped action sent after the
  // stale one. One BroadcastChannel preserves order, so once the fence lands the stale
  // action has already been processed — and dropped — however slow the runner is.
  await a.evaluate((targetTab) => {
    const { postRaw, DEVTOOLS_PROTOCOL, tabId } = window.__harness;
    postRaw({
      protocol: DEVTOOLS_PROTOCOL,
      tabId,
      clientId: tabId,
      cacheId: '',
      ts: Date.now(),
      kind: 'action',
      targetTab,
      stamp: { p: Date.now() + 120_000, l: 0, c: tabId, s: 1 },
      payload: { method: 'set', args: ['fence:key', '"landed"', { parse: 'json' }] },
    });
  }, tabIdB);
  await expect.poll(() => b.evaluate(() => window.__harness.cache.get('fence:key'))).toBe('landed');
  expect(await b.evaluate(() => window.__harness.cache.get('stale:key'))).toBeUndefined();
  // The receiver is healthy: a normal local write still works.
  await b.evaluate(() => window.__harness.cache.set('alive:key', 'ok'));
  expect(await b.evaluate(() => window.__harness.cache.get('alive:key'))).toBe('ok');
});
