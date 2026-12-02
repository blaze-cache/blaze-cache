/**
 * The twelve panel actions (`packages/devtools/src/actions.ts`) against a real wasm
 * cache: `get`/`peek`, `summary`, `set`, `delete`, `clear`, `invalidateTags`, `prune`,
 * `touch`, `resetStats`, `flush`, `hydrate`, `rotate`.
 *
 * Two layers per roadmap intent: the **headless bundle** drives every action with exact
 * assertions (the API a headless consumer uses), and the **panel** drives the mutations a
 * user can actually click, including the `window.confirm` boundary on clear/prune/rotate.
 *
 * Chromium, Firefox and WebKit — IndexedDB and dialogs are engine-divergent surfaces.
 */
import { expect, test } from '@playwright/test';

const DEV = 'http://127.0.0.1:5173';
const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe('the headless action bundle', () => {
  test('get and peek read the live value; summary reads a safe rendering', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(() => {
      const { actions } = window.__harness;
      actions.set('plain:greeting', '"hello"', { parse: 'json' });
      return {
        get: actions.get('user:42'),
        peek: actions.peek('user:42'),
        missing: actions.get('nope'),
        summary: actions.summary('user:42'),
        stringSummary: actions.summary('plain:greeting'),
        // A deny-listed key is summarized as redacted, never as its raw string.
        redacted: actions.summary('auth:token'),
      };
    });

    expect(result.get).toEqual({ name: 'Ada', role: 'admin' });
    expect(result.peek).toEqual(result.get);
    expect(result.missing).toBeUndefined();
    expect(JSON.stringify(result.summary)).toContain('Ada');
    expect(result.stringSummary).toEqual({ kind: 'string', value: 'hello' });
    expect(result.redacted.kind).toBe('redacted');
  });

  test('set parses text and delete removes it', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(() => {
      const { actions, cache } = window.__harness;
      actions.set('direct:key', '"a string"', { parse: 'json' });
      const written = actions.get('direct:key');
      const removed = actions.delete('direct:key');
      return {
        written,
        removed,
        after: actions.get('direct:key'),
        size: cache.stats().size,
      };
    });

    expect(result.written).toBe('a string');
    expect(result.removed).toBe(true);
    expect(result.after).toBeUndefined();
    expect(result.size).toBe(2); // seeds only — the written key is gone again
  });

  test('clear empties the cache without touching the counters', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(() => {
      const { actions, cache } = window.__harness;
      cache.get('user:42');
      const hitsBefore = cache.stats().hits;
      actions.clear();
      return { size: cache.stats().size, hitsBefore, hitsAfter: cache.stats().hits };
    });

    expect(result.size).toBe(0);
    expect(result.hitsAfter).toBe(result.hitsBefore);
  });

  test('invalidateTags removes every tagged entry and reports the keys', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(() => {
      const { actions } = window.__harness;
      actions.set('tagged:1', '"a"', { parse: 'json', tags: ['stale'] });
      actions.set('tagged:2', '"b"', { parse: 'json', tags: ['stale', 'other'] });
      actions.set('kept:1', '"c"', { parse: 'json', tags: ['fresh'] });
      const removed = actions.invalidateTags('stale').sort();
      return {
        removed,
        gone1: actions.get('tagged:1'),
        gone2: actions.get('tagged:2'),
        kept: actions.get('kept:1'),
      };
    });

    expect(result.removed).toEqual(['tagged:1', 'tagged:2']);
    expect(result.gone1).toBeUndefined();
    expect(result.gone2).toBeUndefined();
    expect(result.kept).toBe('c');
  });

  test('prune drops entries whose TTL elapsed', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(async () => {
      const { actions } = window.__harness;
      actions.set('ttl:gone', '"x"', { parse: 'json', ttlMs: 1 });
      actions.set('ttl:stays', '"y"', { parse: 'json', ttlMs: 60_000 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const removed = actions.prune();
      return { removed, gone: actions.get('ttl:gone'), stays: actions.get('ttl:stays') };
    });

    expect(result.removed).toEqual(['ttl:gone']);
    expect(result.gone).toBeUndefined();
    expect(result.stays).toBe('y');
  });

  test('touch reports presence and renews the TTL', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(() => {
      const { actions } = window.__harness;
      return {
        present: actions.touch('user:42'),
        renewed: actions.touch('user:42', { ttlMs: 60_000 }),
        absent: actions.touch('nope'),
      };
    });

    expect(result.present).toBe(true);
    expect(result.renewed).toBe(true);
    expect(result.absent).toBe(false);
  });

  test('resetStats zeroes the counters without touching entries', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(() => {
      const { actions, cache } = window.__harness;
      cache.get('user:42');
      cache.get('nope');
      const before = cache.stats();
      actions.resetStats();
      const after = cache.stats();
      return {
        hitsBefore: before.hits,
        missesBefore: before.misses,
        hitsAfter: after.hits,
        missesAfter: after.misses,
        sizeAfter: after.size,
      };
    });

    expect(result.hitsBefore).toBeGreaterThan(0);
    expect(result.missesBefore).toBeGreaterThan(0);
    expect(result.hitsAfter).toBe(0);
    expect(result.missesAfter).toBe(0);
    expect(result.sizeAfter).toBe(2);
  });
});

test.describe('persistence actions', () => {
  test('flush writes the queued changes to IndexedDB', async ({ page }) => {
    const ns = unique('flush');
    await page.goto(`${DEV}/?persistence=1&ns=${ns}`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const stats = await page.evaluate(async () => {
      const { actions, cache } = window.__harness;
      actions.set('persist:key', '"stored"', { parse: 'json' });
      const queued = cache.persistence.stats().pending;
      await actions.flush();
      return { queued, ...cache.persistence.stats() };
    });

    expect(stats.queued).toBeGreaterThanOrEqual(1); // the debounce cannot have fired (60 s)
    expect(stats.flushes).toBeGreaterThanOrEqual(1);
    expect(stats.recordsWritten).toBeGreaterThanOrEqual(1);
    expect(stats.pending).toBe(0);
    expect(stats.errors).toBe(0);
  });

  test('hydrate restores flushed records into a fresh cache', async ({ page }) => {
    const ns = unique('hydrate');
    await page.goto(`${DEV}/?persistence=1&ns=${ns}`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const result = await page.evaluate(async (namespace) => {
      const { actions, createCache } = window.__harness;
      // Second cache *before* the write: its startup hydrate finds an empty namespace,
      // so the explicit hydrate below is the pass that restores the record.
      const second = await createCache({ capacity: 64, persistence: { namespace } });
      const before = second.cache.persistence.stats();
      actions.set('persist:key', '"stored"', { parse: 'json' });
      await actions.flush();
      await second.actions.hydrate();
      const after = second.cache.persistence.stats();
      return {
        value: second.cache.get('persist:key'),
        hydrates: [before.hydrates, after.hydrates],
        restored: [before.restored, after.restored],
      };
    }, ns);

    expect(result.value).toBe('stored');
    expect(result.hydrates[1]).toBe(result.hydrates[0] + 1);
    // The explicit flush wrote the seeded entries too (60 s debounce kept them pending),
    // so the fresh cache restores everything that was in the namespace, not just one key.
    expect(result.restored[1]).toBeGreaterThanOrEqual(result.restored[0] + 1);
  });

  test('rotate advances the persistence generation', async ({ page }) => {
    const ns = unique('rotate');
    await page.goto(`${DEV}/?persistence=1&ns=${ns}`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const stats = await page.evaluate(async () => {
      const { actions, cache } = window.__harness;
      await actions.rotate('gen-direct');
      return cache.persistence.stats();
    });

    expect(stats.rotations).toBe(1);
    expect(stats.generation).toBe('gen-direct');
  });
});

test.describe('through the panel', () => {
  test('the entries tab drives set, touch and delete', async ({ page }) => {
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const panel = page.getByRole('region', { name: 'Blaze Cache devtools' });
    await panel.getByRole('tab', { name: 'entries' }).click();
    const table = panel.getByRole('table', { name: 'cache entries' });

    // set — the form's value is JSON-parsed by the default "auto" mode.
    await panel.locator('input[name="key"]').fill('ui:written');
    await panel.locator('textarea[name="value"]').fill('"from the form"');
    await panel.getByRole('button', { name: 'Set', exact: true }).click();
    await expect(table.getByRole('button', { name: 'ui:written', exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.__harness.cache.get('ui:written'))).toBe(
      'from the form',
    );

    // touch — reported to the feed like any other write.
    await table
      .locator('tr', { hasText: 'user:42' })
      .getByRole('button', { name: 'touch', exact: true })
      .click();
    await panel.getByRole('tab', { name: 'events' }).click();
    await expect(panel.locator('.blaze-devtools__badge', { hasText: 'touch' })).toBeVisible();

    // delete — one row, no confirmation; only whole-cache actions confirm.
    await panel.getByRole('tab', { name: 'entries' }).click();
    await table
      .locator('tr', { hasText: 'ui:written' })
      .getByRole('button', { name: 'delete' })
      .click();
    await expect(table.getByRole('button', { name: 'ui:written' })).toHaveCount(0);
    expect(await page.evaluate(() => window.__harness.cache.get('ui:written'))).toBeUndefined();
  });

  test('the overview drives prune, clear, reset stats and tag invalidation', async ({ page }) => {
    page.on('dialog', (dialog) => dialog.accept()); // prune + clear confirm
    await page.goto(`${DEV}/`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const panel = page.getByRole('region', { name: 'Blaze Cache devtools' });

    // Generate stats so "reset" has something to zero.
    await page.evaluate(() => {
      window.__harness.cache.get('user:42');
      window.__harness.cache.get('nope');
    });
    const hitsCard = panel.locator('.blaze-devtools__card').filter({ hasText: 'hits' });
    await expect(hitsCard.locator('strong')).not.toHaveText('0');

    // reset stats — commit() refreshes, so the card follows the click.
    await panel.getByRole('button', { name: 'Reset stats' }).click();
    await expect(hitsCard.locator('strong')).toHaveText('0');

    // invalidate by tag — the seeded `user` tag goes, the rest stays.
    await panel.locator('input[name="tags"]').fill('user');
    await panel.getByRole('button', { name: 'Invalidate' }).click();
    await expect
      .poll(() => page.evaluate(() => window.__harness.cache.get('user:42')))
      .toBe(undefined);

    // prune — a confirmed no-op over a cache with nothing expired must not error.
    await panel.getByRole('button', { name: 'Prune' }).click();
    await expect(panel.getByRole('alert')).toHaveCount(0);
    expect(await page.evaluate(() => window.__harness.cache.stats().size)).toBe(1);

    // clear — the confirmed whole-cache action empties it.
    await panel.getByRole('button', { name: 'Clear' }).click();
    await expect.poll(() => page.evaluate(() => window.__harness.cache.stats().size)).toBe(0);
    await panel.getByRole('tab', { name: 'entries' }).click();
    await expect(panel).toContainText('No entries on this page.');
  });

  test('the persistence tab drives flush, hydrate and rotate', async ({ page }) => {
    const ns = unique('ui-persist');
    page.on('dialog', (dialog) => dialog.accept()); // rotate confirms
    await page.goto(`${DEV}/?persistence=1&ns=${ns}`);
    await page.waitForFunction(() => window.__harness?.ready === true);

    const panel = page.getByRole('region', { name: 'Blaze Cache devtools' });
    await panel.getByRole('tab', { name: 'persistence' }).click();

    await page.evaluate(() => {
      window.__harness.actions.set('persist:key', '"stored"', { parse: 'json' });
    });
    const flushesBefore = await page.evaluate(
      () => window.__harness.cache.persistence.stats().flushes,
    );
    await panel.getByRole('button', { name: 'Flush' }).click();
    await expect
      .poll(() => page.evaluate(() => window.__harness.cache.persistence.stats().flushes))
      .toBeGreaterThan(flushesBefore);

    const hydratesBefore = await page.evaluate(
      () => window.__harness.cache.persistence.stats().hydrates,
    );
    await panel.getByRole('button', { name: 'Hydrate' }).click();
    await expect
      .poll(() => page.evaluate(() => window.__harness.cache.persistence.stats().hydrates))
      .toBeGreaterThan(hydratesBefore);

    await panel.locator('input[name="generation"]').fill('gen-ui');
    await panel.getByRole('button', { name: 'Rotate' }).click(); // dialog accepted above
    await expect
      .poll(() => page.evaluate(() => window.__harness.cache.persistence.stats().rotations))
      .toBe(1);
  });
});
