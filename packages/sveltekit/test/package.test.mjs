/**
 * The package's shipped shape: the single-entry exports map, the peer/deps split that
 * keeps one copy of every shared module, and the import-time safety promise — no wasm,
 * no IndexedDB, no DOM in any shipped module, core reached **only** through the one
 * dynamic import that sits behind the `browser` check (the whole point of this package),
 * and never statically from any module (which is what keeps SSR off core's wasm root).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const dist = (file) => new URL(`../dist/${file}`, import.meta.url);
const source = async (file) => readFile(dist(file), 'utf8');

/** Every `.js` file the build emits — one per `src/*.ts`. */
const MAIN = ['index.js', 'cache.js', 'context.js', 'server.js'];
/** …and the declarations that must ship beside them. */
const TYPES = MAIN.map((file) => file.replace(/\.js$/, '.d.ts'));

/**
 * Every module specifier a file resolves **statically** — `import`/`export … from`,
 * plus side-effect imports — from the *code*: comments are stripped first, so a doc
 * sentence that names a package (or quotes the dynamic import it documents) cannot
 * masquerade as an import of it.
 */
const code = (text) => text.replace(/\/\*[^]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

const staticSpecifiers = (raw) => {
  const text = code(raw);
  return [
    ...[...text.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((match) => match[1]),
    ...[...text.matchAll(/(^|[\n;])\s*import\s*["']([^"']+)["']/g)].map((match) => match[2]),
  ];
};

/** Every specifier reached through a runtime `import('…')` — the effect-scoped kind. */
const dynamicSpecifiers = (raw) => {
  const text = code(raw);
  return [...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]);
};

const isCore = (specifier) =>
  specifier === '@blaze-cache/core' || specifier.startsWith('@blaze-cache/core/');

describe('package shape', () => {
  it('declares the single entry point, ESM-only, with its files on disk', async () => {
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.sideEffects, false);
    assert.deepEqual(Object.keys(pkg.exports), ['.'], 'one entry: the root layout imports it');
    assert.deepEqual(pkg.files, ['dist']);
    assert.equal(pkg.exports['.'].require, undefined, 'no CommonJS entry — ESM only');

    for (const entry of Object.values(pkg.exports)) {
      assert.ok(entry.import?.startsWith('./dist/'), `${entry.import} must point into dist`);
      assert.ok(entry.types?.startsWith('./dist/'), `${entry.types} must ship types`);
    }

    for (const file of [...MAIN, ...TYPES]) {
      await readFile(dist(file), 'utf8');
    }
  });

  it('declares the peers that keep one copy of every shared module', () => {
    // The dual-instance guard depends on these being peer-resolved, never re-bundled:
    // `context.js` calls into `@blaze-cache/svelte`, whose own `svelte` must be the
    // app's one copy — two would mean two context keys and two subscription graphs.
    assert.equal(pkg.peerDependencies['@blaze-cache/integration-core'], 'workspace:*');
    assert.equal(pkg.peerDependencies['@blaze-cache/svelte'], 'workspace:*');
    // Svelte 5 only: the package is built on runes-era `mount`/`render` semantics.
    assert.equal(pkg.peerDependencies.svelte, '^5.0.0');

    // …while core is a *dependency* (workspace convention for the shared layer) — and
    // the peers must never appear there, or the shared modules would load twice.
    assert.equal(pkg.dependencies['@blaze-cache/core'], 'workspace:*');
    for (const peer of ['@blaze-cache/integration-core', '@blaze-cache/svelte', 'svelte']) {
      assert.equal(pkg.dependencies[peer], undefined, `${peer} is a peer, not a nested copy`);
    }
  });
});

describe('import-time safety of the shipped modules', () => {
  it('reaches @blaze-cache/core only through the one dynamic import in cache.js', async () => {
    const reached = [];
    for (const file of MAIN) {
      const text = await source(file);
      assert.deepEqual(
        staticSpecifiers(text).filter(isCore),
        [],
        `${file} statically imports core — a server render would load wasm`,
      );
      for (const specifier of dynamicSpecifiers(text)) {
        if (isCore(specifier)) reached.push(`${file} → ${specifier}`);
      }
    }
    assert.deepEqual(reached, ['cache.js → @blaze-cache/core'], 'exactly one lazy entry');
  });

  it('checks `browser` before that import — the gate sits ahead of core', async () => {
    const text = code(await source('cache.js'));
    const gate = text.indexOf('if (!browser)');
    const load = text.indexOf("import('@blaze-cache/core')");
    assert.ok(gate !== -1, 'the browser check survives the build');
    assert.ok(load !== -1, 'the dynamic import survives the build');
    assert.ok(
      gate < load,
      'the check must precede the import — on the server the line is never reached',
    );
  });

  it('touches neither wasm nor IndexedDB in any shipped module', async () => {
    for (const file of MAIN) {
      const text = await source(file);
      assert.ok(!/\bWebAssembly\.\w+\(/.test(text), `${file} calls WebAssembly`);
      assert.ok(!/\bindexedDB\.\w+\(/.test(text), `${file} calls indexedDB`);
      assert.ok(!text.includes('blaze_cache_wasm'), `${file} names the wasm asset`);
    }
  });

  it('never touches the DOM itself — Svelte owns it, this wiring does not', async () => {
    for (const file of MAIN) {
      const text = await source(file);
      assert.ok(!/\bdocument\.\w+\(/.test(text), `${file} calls document`);
      assert.ok(!/\bwindow\.\w+\(/.test(text), `${file} calls window`);
    }
  });
});
