/**
 * The package's shipped shape: the exports map, the `'use client'` boundary, and the
 * server-safety promise the Stage 2 check enforces — the root entry must never reach
 * `@blaze-cache/core`'s wasm-backed root **statically**, and no root file may touch
 * wasm or IndexedDB at all.
 *
 * The `./fetch` subpath is the deliberate exception (it pulls `@blaze-cache/fetch`, which
 * hashes keys through core's root) — which is exactly why it is a separate entry the
 * build-time server-bundle check can hold apart.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const dist = (file) => new URL(`../dist/${file}`, import.meta.url);
const source = async (file) => readFile(dist(file), 'utf8');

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
  it('declares exactly the two entry points, and they ship', async () => {
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.sideEffects, false);
    assert.deepEqual(Object.keys(pkg.exports), ['.', './fetch']);
    assert.deepEqual(pkg.files, ['dist']);

    for (const entry of Object.values(pkg.exports)) {
      assert.ok(entry.import?.startsWith('./dist/'), `${entry.import} must point into dist`);
      assert.ok(entry.types?.startsWith('./dist/'), `${entry.types} must ship types`);
      await readFile(dist(entry.import.slice('./dist/'.length)), 'utf8');
      await readFile(dist(entry.types.slice('./dist/'.length)), 'utf8');
    }
  });

  it('declares the peers that keep one copy of every shared module', () => {
    for (const peer of ['@blaze-cache/integration-core', '@blaze-cache/react', 'react', 'next']) {
      assert.ok(pkg.peerDependencies[peer], `${peer} must be a peer, not a nested copy`);
    }
    // The dual-instance guard depends on these being peer-resolved, never re-bundled.
    assert.equal(pkg.peerDependencies['@blaze-cache/react'], 'workspace:*');
    assert.equal(pkg.peerDependencies['@blaze-cache/integration-core'], 'workspace:*');
  });

  it('marks every shipped module as client code', async () => {
    for (const file of ['index.js', 'provider.js', 'window.js', 'fetch.js']) {
      const text = await source(file);
      assert.ok(
        text.startsWith("'use client';") || text.startsWith('"use client";'),
        `${file} must open with the use client directive`,
      );
    }
  });
});

describe('server safety of the root entry', () => {
  // The dynamic `import('@blaze-cache/core')` inside the provider's effect is the one
  // permitted reach: it can only run where effects run, i.e. never during SSR.
  const ROOT_FILES = ['index.js', 'provider.js', 'window.js'];

  it('never imports core’s wasm-backed root statically', async () => {
    for (const file of ROOT_FILES) {
      const specifiers = staticSpecifiers(await source(file));
      assert.ok(
        !specifiers.includes('@blaze-cache/core') && !specifiers.includes('@blaze-cache/core/wasm'),
        `${file} reaches @blaze-cache/core at module scope (${specifiers.join(', ')}) — a server render would load wasm`,
      );
    }
  });

  it('reaches core only through the effect-scoped dynamic import', async () => {
    const provider = await source('provider.js');
    assert.deepEqual(
      dynamicSpecifiers(provider).filter((specifier) => specifier.startsWith('@blaze-cache/core')),
      ['@blaze-cache/core'],
      'the cache is still created in an effect via exactly one dynamic import',
    );
    // …and the root barrel must not pull the fetch subpath (which *does* import core's
    // root) into a server bundle by accident.
    const barrel = await source('index.js');
    assert.ok(
      !staticSpecifiers(barrel).some((specifier) => specifier.includes('/fetch')),
      'the root barrel never re-exports ./fetch',
    );
  });

  it('touches neither wasm nor IndexedDB in any root module', async () => {
    for (const file of ROOT_FILES) {
      const text = await source(file);
      assert.ok(!/\bWebAssembly\.\w+\(/.test(text), `${file} calls WebAssembly`);
      assert.ok(!/\bindexedDB\.\w+\(/.test(text), `${file} calls indexedDB`);
      assert.ok(!/\bdocument\.\w+\(/.test(text), `${file} touches the DOM at module scope`);
    }
  });

  it('keeps the fetch subpath out of the root’s import graph', async () => {
    for (const file of ROOT_FILES) {
      const text = await source(file);
      const reached = [...staticSpecifiers(text), ...dynamicSpecifiers(text)];
      assert.ok(
        !reached.some((specifier) => specifier.includes('fetch')),
        `${file} must not reach @blaze-cache/fetch — that is what ./fetch exists for (reached: ${reached.join(', ')})`,
      );
    }
  });
});
