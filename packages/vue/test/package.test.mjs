/**
 * The package's shipped shape: the exports map, the peer/deps split that keeps one copy
 * of every shared module, and the import-time safety promise — the root must never reach
 * `@blaze-cache/core`'s wasm-backed root **statically**, and no module may touch wasm,
 * IndexedDB or the DOM at all (Vue owns the DOM; this binding only ever talks to the
 * cache and the reactivity system).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const dist = (file) => new URL(`../dist/${file}`, import.meta.url);
const source = async (file) => readFile(dist(file), 'utf8');

/** Every `.js` file the build emitted — the ones that actually execute. */
const SHIPPED = ['index.js', 'plugin.js', 'query.js', 'tag.js', 'value.js'];

/**
 * Every module specifier a file resolves **statically** — `import`/`export … from`,
 * plus side-effect imports. Comments are ignored, so a doc sentence that *names* a
 * package cannot masquerade as an import of it.
 */
const staticSpecifiers = (text) => [
  ...[...text.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((match) => match[1]),
  ...[...text.matchAll(/(^|[\n;])\s*import\s*["']([^"']+)["']/g)].map((match) => match[2]),
];

/** Every specifier reached through a runtime `import('…')` — the effect-scoped kind. */
const dynamicSpecifiers = (text) => [
  ...[...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]),
];

describe('package shape', () => {
  it('declares exactly one entry point, and it ships', async () => {
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.sideEffects, false);
    assert.deepEqual(Object.keys(pkg.exports), ['.']);
    assert.deepEqual(pkg.files, ['dist']);

    for (const entry of Object.values(pkg.exports)) {
      assert.ok(entry.import?.startsWith('./dist/'), `${entry.import} must point into dist`);
      assert.ok(entry.types?.startsWith('./dist/'), `${entry.types} must ship types`);
      await readFile(dist(entry.import.slice('./dist/'.length)), 'utf8');
      await readFile(dist(entry.types.slice('./dist/'.length)), 'utf8');
    }
  });

  it('declares the peers that keep one copy of every shared module', () => {
    for (const peer of ['@blaze-cache/integration-core', 'vue']) {
      assert.ok(pkg.peerDependencies[peer], `${peer} must be a peer, not a nested copy`);
    }
    // The dual-instance guard depends on these being peer-resolved, never re-bundled.
    assert.equal(pkg.peerDependencies['@blaze-cache/integration-core'], 'workspace:*');
    // The Vue major the composables are written against (getCurrentScope, shallowRef).
    assert.equal(pkg.peerDependencies.vue, '^3.5.0');

    // …while core is a *dependency*: only the options/factory path loads it, and that
    // path is a dynamic import, so a ready-made-cache app never pays for it.
    assert.equal(pkg.dependencies['@blaze-cache/core'], 'workspace:*');
  });
});

describe('import-time safety of the shipped modules', () => {
  it('never imports core’s wasm-backed root statically', async () => {
    for (const file of SHIPPED) {
      const specifiers = staticSpecifiers(await source(file));
      assert.ok(
        !specifiers.includes('@blaze-cache/core') &&
          !specifiers.some((specifier) => specifier.startsWith('@blaze-cache/core/')),
        `${file} reaches @blaze-cache/core at module scope (${specifiers.join(', ')}) — importing this package would load wasm`,
      );
    }
  });

  it('reaches core through exactly one deferred dynamic import', async () => {
    const reached = [];
    for (const file of SHIPPED) {
      reached.push(...dynamicSpecifiers(await source(file)).map((spec) => `${file}:${spec}`));
    }
    assert.deepEqual(
      reached,
      ['plugin.js:@blaze-cache/core'],
      'the cache is created from options/factory via exactly one dynamic import, in the plugin',
    );
  });

  it('touches neither wasm nor IndexedDB in any shipped module', async () => {
    for (const file of SHIPPED) {
      const text = await source(file);
      assert.ok(!/\bWebAssembly\.\w+\(/.test(text), `${file} calls WebAssembly`);
      assert.ok(!/\bindexedDB\.\w+\(/.test(text), `${file} calls indexedDB`);
    }
  });

  it('never touches the DOM itself — Vue owns it, this binding does not', async () => {
    for (const file of SHIPPED) {
      const text = await source(file);
      assert.ok(!/\bdocument\.\w+\(/.test(text), `${file} calls document`);
      assert.ok(!/\bwindow\.\w+\(/.test(text), `${file} calls window`);
    }
  });
});
