/**
 * The package's shipped shape: the exports map, the peer/deps split that keeps one copy
 * of every shared module, and the import-time safety promise — this binding depends on
 * `@blaze-cache/vue` and `@blaze-cache/integration-core` only (never core's wasm-backed
 * root, not even dynamically: Pinia never *creates* a cache, it binds one the app
 * already has), and no module may touch wasm, IndexedDB or the DOM at all (Vue owns the
 * DOM; this binding only ever talks to the cache and the reactivity system).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const dist = (file) => new URL(`../dist/${file}`, import.meta.url);
const source = async (file) => readFile(dist(file), 'utf8');

/** Every `.js` file the build emitted — the ones that actually execute. */
const SHIPPED = ['index.js', 'plugin.js', 'purge.js'];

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
    for (const peer of ['@blaze-cache/integration-core', '@blaze-cache/vue', 'pinia', 'vue']) {
      assert.ok(pkg.peerDependencies[peer], `${peer} must be a peer, not a nested copy`);
    }
    // The dual-instance guard depends on these being peer-resolved, never re-bundled.
    assert.equal(pkg.peerDependencies['@blaze-cache/integration-core'], 'workspace:*');
    assert.equal(pkg.peerDependencies['@blaze-cache/vue'], 'workspace:*');
    // The majors this plugin is written against: both declared `PiniaPlugin` identically.
    assert.equal(pkg.peerDependencies.pinia, '^2.0.0 || ^3.0.0');
    // The Vue major `getCurrentScope`/`toRaw` come from (via `@blaze-cache/vue`).
    assert.equal(pkg.peerDependencies.vue, '^3.5.0');

    // …while `@blaze-cache/core` is *not* a dependency at all: this binding never
    // creates a cache — it binds the one `createBlazePlugin` installed.
    assert.equal(pkg.dependencies?.['@blaze-cache/core'], undefined);
  });
});

describe('import-time safety of the shipped modules', () => {
  it('never reaches @blaze-cache/core — statically or dynamically', async () => {
    for (const file of SHIPPED) {
      const text = await source(file);
      const specifiers = [...staticSpecifiers(text), ...dynamicSpecifiers(text)];
      assert.ok(
        !specifiers.some(
          (specifier) =>
            specifier === '@blaze-cache/core' || specifier.startsWith('@blaze-cache/core/'),
        ),
        `${file} reaches @blaze-cache/core (${specifiers.join(', ')}) — importing this package would load wasm`,
      );
    }
  });

  it('statically imports only its peers and its own files', async () => {
    const expected = {
      'index.js': ['./plugin.js', './purge.js'],
      'plugin.js': [
        '@blaze-cache/integration-core',
        '@blaze-cache/integration-core/snapshot',
        '@blaze-cache/vue',
        'vue',
      ],
      'purge.js': ['@blaze-cache/integration-core'],
    };
    for (const [file, want] of Object.entries(expected)) {
      const got = [...new Set(staticSpecifiers(await source(file)))].sort();
      assert.deepEqual(got, [...want].sort(), `${file} imports ${JSON.stringify(got)}`);
    }
  });

  it('contains no dynamic import at all — nothing deferred, nothing to load late', async () => {
    for (const file of SHIPPED) {
      const reached = dynamicSpecifiers(await source(file));
      assert.deepEqual(reached, [], `${file} defers ${JSON.stringify(reached)}`);
    }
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

  it('ships declarations that never name a core type either', async () => {
    for (const file of SHIPPED) {
      const declaration = file.replace(/\.js$/, '.d.ts');
      const specifiers = staticSpecifiers(await source(declaration));
      assert.ok(
        !specifiers.some(
          (specifier) =>
            specifier === '@blaze-cache/core' || specifier.startsWith('@blaze-cache/core/'),
        ),
        `${declaration} types reach @blaze-cache/core (${JSON.stringify(specifiers)})`,
      );
    }
  });
});
