/**
 * Tiered offline storage across tabs (0.5.0-beta.4, roadmap Stage 4 item 4 + acceptance:
 * "tiered cross-tab tests green").
 *
 * The harness's `?tiered=1` mode creates a tiered cache with the core cross-tab channel
 * on, which is the exact configuration the roadmap pins down: strategy defaults to
 * `invalidate` there, so tabs exchange tombstones and versions — never a payload — and a
 * hidden peer can neither flood the channel nor resurrect a stale value.
 *
 * Both pages share one IndexedDB namespace (the `ns=` param drives both the sync channel
 * and persistence), so storage is the common source of truth: what one tab flushes the
 * other tab's `getAsync()` reads. These tests cover the three guarantees that follow:
 *
 *  1. a large write crosses the wire as a tombstone only — the value never appears in
 *     any BroadcastChannel message, in either direction;
 *  2. a peer's `delete()` reaches the other tab's memory (tombstone) *and* its disk row
 *     (shared namespace), so `getAsync()` cannot resurrect the deleted value;
 *  3. `invalidateTags()` from one tab drops the peer's resident copy and its stored rows,
 *     so an async read after the tombstone misses instead of reviving the profile.
 *
 * Chromium-only: the new spec file inherits the config's default `testMatch`, which the
 * harness reserves for Chromium (BroadcastChannel and IndexedDB are engine-identical, and
 * the engine-divergent suites are the render/action ones).
 */
import { expect, test } from '@playwright/test';

const DEV = 'http://127.0.0.1:5173';
const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const url = (ns) => `${DEV}/?ns=${ns}&tiered=1&open=0`;

/**
 * Opens two pages of one tiered namespace with a wiretap installed before any script runs:
 * every BroadcastChannel message either page sends is recorded (as JSON) for the payload
 * assertions. Returns `[a, b]` once both harnesses are ready.
 */
async function openTieredPair(context, ns) {
  const [a, b] = await Promise.all([context.newPage(), context.newPage()]);
  for (const page of [a, b]) {
    await page.addInitScript(() => {
      window.__wire = [];
      const post = BroadcastChannel.prototype.postMessage;
      BroadcastChannel.prototype.postMessage = function recorded(data) {
        try {
          window.__wire.push(JSON.stringify(data));
        } catch {
          // An unserializable message is not payload evidence either way.
        }
        return post.call(this, data);
      };
    });
  }
  await Promise.all([a.goto(url(ns)), b.goto(url(ns))]);
  await Promise.all([
    a.waitForFunction(() => window.__harness?.ready === true),
    b.waitForFunction(() => window.__harness?.ready === true),
  ]);
  return [a, b];
}

const wireOf = async (...pages) =>
  (await Promise.all(pages.map((page) => page.evaluate(() => window.__wire)))).flat();

test('a tiered write travels as a tombstone — the value never crosses the wire', async ({
  context,
}) => {
  const ns = unique('tiered-wire');
  const [a, b] = await openTieredPair(context, ns);
  const payload = 'P'.repeat(40_000);

  // B holds its own copy first, so the tombstone that follows has something to remove:
  // a peer whose `get('big:key')` flips from a value to `undefined` proves the message
  // arrived, and the wiretap proves what it did *not* carry.
  await b.evaluate((value) => {
    window.__harness.cache.set('big:key', value.slice(0, 3), { tags: ['big'] });
  }, payload);
  expect(await b.evaluate(() => window.__harness.cache.get('big:key'))).toBe('PPP');

  await a.evaluate((value) => {
    window.__harness.cache.set('big:key', value, { tags: ['big'], sizeHint: value.length });
  }, payload);
  expect(await a.evaluate(() => window.__harness.cache.get('big:key'))).toBe(payload);

  // The tombstone reached B and dropped its copy instead of delivering a value.
  await expect.poll(() => b.evaluate(() => window.__harness.cache.get('big:key'))).toBeUndefined();

  const wire = [
    ...(await a.evaluate(() => window.__wire)),
    ...(await b.evaluate(() => window.__wire)),
  ];
  const sets = wire.filter((raw) => raw.includes('"kind":"set"'));
  expect(sets.length, 'the write was observed on the channel').toBeGreaterThan(0);
  for (const raw of sets) {
    expect(raw, 'a tiered set message is a tombstone, not a payload').not.toContain(
      payload.slice(0, 200),
    );
  }
  expect(wire.join('\n'), 'no channel anywhere carried the 40 KB value').not.toContain(
    payload.slice(0, 5_000),
  );

  await a.close();
  await b.close();
});

test('a peer delete reaches the other tab and its async read cannot resurrect it', async ({
  context,
}) => {
  const ns = unique('tiered-del');
  const [a, b] = await openTieredPair(context, ns);

  await b.evaluate(async (key) => {
    window.__harness.cache.set(key, 'doomed', { tags: ['doomed'] });
    await window.__harness.cache.flush(); // shared namespace: the row is on disk now
  }, 'dk:1');
  expect(await b.evaluate(() => window.__harness.cache.get('dk:1'))).toBe('doomed');

  // A never held it in memory: in tiered mode its delete queues the disk removal too.
  await a.evaluate(async (key) => {
    window.__harness.cache.delete(key);
    await window.__harness.cache.flush();
  }, 'dk:1');

  // Memory: the tombstone drops B's resident copy...
  await expect.poll(() => b.evaluate(() => window.__harness.cache.get('dk:1'))).toBeUndefined();
  // ...and disk: A's flush removed the shared row, so the async path misses as well.
  expect(await b.evaluate(() => window.__harness.cache.getAsync('dk:1'))).toBeUndefined();
  expect(await b.evaluate(() => window.__harness.cache.has('dk:1'))).toBe(false);

  await a.close();
  await b.close();
});

test('a peer tag invalidation sweeps stored rows the other tab would read back', async ({
  context,
}) => {
  const ns = unique('tiered-tags');
  const [a, b] = await openTieredPair(context, ns);

  await b.evaluate(async () => {
    window.__harness.cache.set('user:profile', 'profile-b', { tags: ['user'] });
    await window.__harness.cache.flush();
  });
  expect(await b.evaluate(() => window.__harness.cache.get('user:profile'))).toBe('profile-b');

  await a.evaluate(async () => {
    window.__harness.cache.invalidateTags('user');
    await window.__harness.cache.flush();
  });

  // B's resident copy is gone via the tombstone...
  await expect
    .poll(() => b.evaluate(() => window.__harness.cache.get('user:profile')))
    .toBeUndefined();
  // ...and neither the pending-tag guard nor B's own sweep lets getAsync revive it.
  expect(await b.evaluate(() => window.__harness.cache.getAsync('user:profile'))).toBeUndefined();
  expect(
    await b.evaluate(() =>
      window.__harness.cache.queryAsync({ tags: { any: ['user'] }, limit: 10 }),
    ),
  ).toMatchObject({
    items: [],
  });

  // Invalidation is metadata-only on the channel too: the profile value never appears.
  const wire = [
    ...(await a.evaluate(() => window.__wire)),
    ...(await b.evaluate(() => window.__wire)),
  ];
  expect(wire.join('\n')).not.toContain('profile-b');

  await a.close();
  await b.close();
});
