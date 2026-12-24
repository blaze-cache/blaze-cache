/**
 * The package's shipped shape: the exports map, the peer/deps split that keeps one copy
 * of every shared module, and the import-time safety promise — no wasm, IndexedDB or DOM
 * anywhere in the shipped modules, and `@blaze-cache/core` never reached at all, because
 * this binding only ever talks to a cache that arrives ready-made through the context.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const dist = (file) => new URL(`../dist/${file}`, import.meta.url);
const source = async (file) => readFile(dist(file), 'utf8');

/** Every `.js` file the build emitted — the ones that actually execute. */
const SHIPPED = ['index.js', 'guard.js', 'context.js', 'value.js', 'query.js', 'async.js'];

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
    for (const peer of ['@blaze-cache/integration-core', 'solid-js']) {
      assert.ok(pkg.peerDependencies[peer], `${peer} must be a peer, not a nested copy`);
    }
    // The dual-instance guard depends on these being peer-resolved, never re-bundled.
    assert.equal(pkg.peerDependencies['@blaze-cache/integration-core'], 'workspace:*');
    // The Solid major the accessors are written against (createContext, createComputed,
    // the `solid-js/web` subpath the client-only guard reads `isServer` from).
    assert.equal(pkg.peerDependencies['solid-js'], '^1.9.0');

    // …while core is a *dependency* (workspace convention for the shared layer), even
    // though nothing in this package ever imports it — see the assertion below.
    assert.equal(pkg.dependencies['@blaze-cache/core'], 'workspace:*');
  });
});

describe('import-time safety of the shipped modules', () => {
  it('never reaches @blaze-cache/core — the cache arrives ready-made', async () => {
    const reached = [];
    for (const file of SHIPPED) {
      const text = await source(file);
      for (const specifier of [...staticSpecifiers(text), ...dynamicSpecifiers(text)]) {
        if (specifier === '@blaze-cache/core' || specifier.startsWith('@blaze-cache/core/')) {
          reached.push(`${file}:${specifier}`);
        }
      }
    }
    assert.deepEqual(
      reached,
      [],
      `${reached.join(', ')} reaches @blaze-cache/core — importing this package would load wasm`,
    );
  });

  it('touches neither wasm nor IndexedDB in any shipped module', async () => {
    for (const file of SHIPPED) {
      const text = await source(file);
      assert.ok(!/\bWebAssembly\.\w+\(/.test(text), `${file} calls WebAssembly`);
      assert.ok(!/\bindexedDB\.\w+\(/.test(text), `${file} calls indexedDB`);
    }
  });

  it('never touches the DOM itself — Solid renders, this binding does not', async () => {
    for (const file of SHIPPED) {
      const text = await source(file);
      assert.ok(!/\bdocument\.\w+\(/.test(text), `${file} calls document`);
      assert.ok(!/\bwindow\.\w+\(/.test(text), `${file} calls window`);
    }
  });
});
