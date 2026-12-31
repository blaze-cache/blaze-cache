/**
 * Shared plumbing for the example specs.
 *
 * Every example is checked for the same failure modes: the page must boot (a wasm or
 * hydration error surfaces as a `pageerror` or a console error), do one cache-backed
 * round trip through the UI, and survive a reload — persistence is on by default in
 * every example, so a reload that loses the entry means IndexedDB did not really work.
 */

/**
 * The eight todo-shaped examples: same fake API (or local seed), same `new todo` UI.
 *
 * `seedTotal` marks the two examples that seed **8** records locally but render **5 per
 * page**: which five land on page one depends on which millisecond each seed write
 * crossed (inverted-timestamp keys order newest-first across milliseconds, oldest-first
 * within one), so a specific row is a race. Those specs assert the query's `withTotal`
 * count instead — pagination-independent and still proof the whole seed landed through
 * the cache. The HTTP examples show all three fake-API todos on page one, so they keep
 * the direct row assertion.
 */
export const TODO_APPS = [
  { name: 'axios', port: 4182, seed: 'ship the wasm core' },
  { name: 'fetch', port: 4183, seed: 'ship the wasm core' },
  { name: 'ky', port: 4184, seed: 'ship the wasm core' },
  { name: 'ofetch', port: 4185, seed: 'ship the wasm core' },
  { name: 'react-query', port: 4186, seed: 'ship the wasm core' },
  { name: 'swr', port: 4187, seed: 'ship the wasm core' },
  { name: 'react', port: 4188, seed: 'Wire the provider up', seedTotal: 8 },
  { name: 'solid', port: 4189, seed: 'Wire the provider up', seedTotal: 8 },
];

/**
 * Collects page errors and console errors for the whole test. Favicon 404s are noise
 * (Chromium logs them as console errors); everything else fails the assertion at the end.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {string[]}
 */
export function watchPage(page) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (text.includes('favicon')) return;
    errors.push(`console: ${text}`);
  });
  return errors;
}

/** The example base URL for a named app. */
export function urlFor(name, port) {
  return `http://127.0.0.1:${port}/`;
}

/**
 * Adds a todo through the shared UI (placeholder + Enter) and asserts it rendered.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} text
 */
export async function addTodo(page, text) {
  const input = page.getByPlaceholder('new todo');
  await input.fill(text);
  await input.press('Enter');
  await page.getByText(text).waitFor();
}
