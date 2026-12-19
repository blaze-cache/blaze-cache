/**
 * The package's packaging promises: `/snapshot` must stay server-safe, every declared
 * entry point must exist, and the package must stay side-effect free and ESM-only.
 *
 * These are checked against the **built** output rather than the sources, because that is
 * what a bundler and a Node server actually load.
 */
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const dist = (file) => new URL(`../dist/${file}`, import.meta.url);

/** Every `from '…'` specifier in a built module. */
async function importsOf(file) {
  const source = await readFile(dist(file), 'utf8');
  return [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
}

describe('package shape', () => {
  it('is ESM-only with sideEffects: false', () => {
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.sideEffects, false, 'a binding must be tree-shakeable down to nothing');
    assert.equal(pkg.main, 'dist/index.js');
    assert.equal(pkg.types, 'dist/index.d.ts');
    assert.deepEqual(Object.keys(pkg.exports), ['.', './snapshot', './testing']);
  });

  it('declares every entry point it exports, and those files exist', async () => {
    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      assert.ok(entry.import?.startsWith('./dist/'), `${subpath} must point into dist`);
      assert.ok(entry.types?.startsWith('./dist/'), `${subpath} must ship types`);
      await access(new URL(entry.import, new URL('../package.json', import.meta.url)));
      await access(new URL(entry.types, new URL('../package.json', import.meta.url)));
    }
  });

  it('ships dist and nothing else', () => {
    assert.deepEqual(pkg.files, ['dist']);
    assert.equal(pkg.private, undefined, 'the package must be publishable');
    assert.equal(pkg.publishConfig.access, 'public');
  });

  it('declares no framework dependency anywhere in its graph', () => {
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['@blaze-cache/core']);
    assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}), []);
    for (const name of Object.keys(pkg.devDependencies ?? {})) {
      assert.ok(
        !/^(react|vue|svelte|solid-js)$/.test(name),
        `${name} must not appear — the runtime is framework-free`,
      );
    }
  });
});

describe('/snapshot is server-safe', () => {
  it('imports nothing from core except the frozen /shared entry', async () => {
    const specifiers = await importsOf('snapshot.js');
    const coreImports = specifiers.filter((specifier) => specifier.startsWith('@blaze-cache/core'));
    assert.deepEqual(
      coreImports,
      ['@blaze-cache/core/shared'],
      'a server bundle must never reach core\u2019s wasm-backed root',
    );
    for (const specifier of specifiers) {
      assert.ok(
        !specifier.startsWith('@blaze-cache/core/') || specifier === '@blaze-cache/core/shared',
        `unexpected core import: ${specifier}`,
      );
      assert.ok(!specifier.includes('/wasm'), `wasm import: ${specifier}`);
      assert.ok(!specifier.startsWith('@blaze-cache/devtools'), `devtools import: ${specifier}`);
    }
    // The one permitted relative reach is the overlay store: a core-free, DOM-free module
    // the runtime shares with this entry, so both readers see exactly one map per cache.
    assert.deepEqual(
      specifiers.filter((specifier) => specifier.startsWith('.')),
      ['./overlay.js'],
      '/snapshot may reach only its own overlay store, never the runtime',
    );
    const overlay = await importsOf('overlay.js');
    assert.deepEqual(
      overlay.filter((specifier) => specifier.startsWith('@blaze-cache/')),
      [],
      'the shared overlay store must stay free of runtime imports too',
    );
    const overlaySource = await readFile(dist('overlay.js'), 'utf8');
    for (const [pattern, name] of [
      [/\bWebAssembly\.\w+\(/, 'WebAssembly'],
      [/\bindexedDB\.\w+\(/, 'IndexedDB'],
      [/\bdocument\.\w+\(/, 'document'],
      [/\bwindow\.\w+\(/, 'window'],
    ]) {
      assert.ok(!pattern.test(overlaySource), `overlay.js reaches for ${name} at module scope`);
    }
  });

  it('keeps core types type-only in the emitted declarations', async () => {
    const source = await readFile(dist('snapshot.js'), 'utf8');
    assert.ok(
      !source.includes("import('@blaze-cache/core')") &&
        !source.includes("from '@blaze-cache/core'"),
      'the root of core must not be reachable at runtime',
    );
    const declarations = await readFile(dist('snapshot.d.ts'), 'utf8');
    assert.match(
      declarations,
      /import type \{[^}]*BlazeCache[^}]*\} from '@blaze-cache\/core'/,
      'core types must be erased imports, not value imports',
    );
  });

  it('touches no wasm, IndexedDB or DOM API at module scope', async () => {
    // Call-shaped patterns: prose in the emitted JSDoc may legitimately mention these
    // globals, what must never appear is code that reaches for them.
    const forbidden = [
      [/\bWebAssembly\.\w+\(/, 'WebAssembly'],
      [/\bindexedDB\.\w+\(/, 'IndexedDB'],
      [/\blocalStorage\.\w+\(/, 'localStorage'],
      [/\bdocument\.\w+\(/, 'document'],
      [/\bwindow\.\w+\(/, 'window'],
      [/\bnavigator\.\w+\(/, 'navigator'],
    ];
    for (const file of ['index.js', 'snapshot.js', 'testing.js']) {
      const source = await readFile(dist(file), 'utf8');
      for (const [pattern, name] of forbidden) {
        assert.ok(!pattern.test(source), `${file} reaches for ${name} at module scope`);
      }
    }
  });
});

describe('the other entry points', () => {
  it('the root barrel reaches only its own modules', async () => {
    const specifiers = await importsOf('index.js');
    for (const specifier of specifiers) {
      assert.ok(specifier.startsWith('./'), `unexpected import: ${specifier}`);
      assert.ok(
        !specifier.startsWith('@blaze-cache/'),
        'the barrel must not pull core in at runtime — every core import is type-only',
      );
    }
  });

  it('the testing entry point pulls in the runtime but not core', async () => {
    const specifiers = await importsOf('testing.js');
    assert.deepEqual(
      specifiers.filter((specifier) => specifier.startsWith('@blaze-cache/core')),
      [],
      'the harness drives the cache it is handed; it needs no core import of its own',
    );
    assert.ok(specifiers.includes('./multiplexer.js'), 'the suite runs on the shared runtime');
    assert.ok(specifiers.includes('./snapshot.js'), 'the suite covers the snapshot bridge');
  });
});
