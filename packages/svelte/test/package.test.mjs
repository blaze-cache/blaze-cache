/**
 * The package's shipped shape: the two-entry exports map (`.` for Svelte 4/5, `/runes`
 * for Svelte 5.7+), the peer/deps split that keeps one copy of every shared module, and
 * the import-time safety promise — no wasm, no IndexedDB, no DOM in any shipped module,
 * core never reached at all (the cache always arrives ready-made through the context),
 * and the main entry never dragging in `svelte/reactivity` (that import alone would
 * break Svelte 4 consumers of this package).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const dist = (file) => new URL(`../dist/${file}`, import.meta.url);
const source = async (file) => readFile(dist(file), 'utf8');
const exists = async (file) => {
  try {
    await readFile(dist(file));
    return true;
  } catch {
    return false;
  }
};

/** Every `.js` file the build may emit — `runes.svelte.js` only on Svelte 5. */
const MAIN = ['index.js', 'context.js', 'value.js', 'query.js'];
const RUNES = 'runes.svelte.js';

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
  it('declares both entry points, and the ones that shipped are on disk', async () => {
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.sideEffects, false);
    assert.deepEqual(Object.keys(pkg.exports), ['.', './runes']);
    assert.deepEqual(pkg.files, ['dist']);

    for (const entry of Object.values(pkg.exports)) {
      assert.ok(entry.import?.startsWith('./dist/'), `${entry.import} must point into dist`);
      assert.ok(entry.types?.startsWith('./dist/'), `${entry.types} must ship types`);
    }

    // The main entry always ships; `/runes` ships iff the installed Svelte could
    // compile it (Svelte 4 skips the module entirely — by design, not by accident).
    for (const file of [...MAIN, 'index.d.ts', 'context.d.ts', 'value.d.ts', 'query.d.ts']) {
      await readFile(dist(file), 'utf8');
    }
    const runesShipped = await exists(RUNES);
    assert.equal(
      runesShipped,
      await exists('runes.svelte.d.ts'),
      'the runes JavaScript and its declarations ship together or not at all',
    );
    if (runesShipped) {
      await readFile(dist('runes.svelte.d.ts'), 'utf8');
    } else {
      assert.equal(
        Object.keys(pkg.exports).includes('./runes'),
        true,
        'the export stays declared — only its files are absent without compileModule',
      );
    }
  });

  it('declares the peers that keep one copy of every shared module', () => {
    for (const peer of ['@blaze-cache/integration-core', 'svelte']) {
      assert.ok(pkg.peerDependencies[peer], `${peer} must be a peer, not a nested copy`);
    }
    // The dual-instance guard depends on these being peer-resolved, never re-bundled.
    assert.equal(pkg.peerDependencies['@blaze-cache/integration-core'], 'workspace:*');
    // The Svelte range the compat path is written against (readable + context).
    assert.equal(pkg.peerDependencies.svelte, '^4.2.0 || ^5.0.0');

    // …while core is a *dependency* (workspace convention for the shared layer), even
    // though no shipped module reaches it at runtime — see the safety block below.
    assert.equal(pkg.dependencies['@blaze-cache/core'], 'workspace:*');
  });
});

describe('import-time safety of the shipped modules', () => {
  it('never reaches @blaze-cache/core at runtime — the cache arrives through the context', async () => {
    for (const file of [...MAIN, ...((await exists(RUNES)) ? [RUNES] : [])]) {
      const text = await source(file);
      const reached = [...staticSpecifiers(text), ...dynamicSpecifiers(text)].filter(
        (specifier) =>
          specifier === '@blaze-cache/core' || specifier.startsWith('@blaze-cache/core/'),
      );
      assert.deepEqual(
        reached,
        [],
        `${file} reaches @blaze-cache/core (${reached.join(', ')}) — importing this package would load wasm`,
      );
    }
  });

  it('touches neither wasm nor IndexedDB in any shipped module', async () => {
    for (const file of [...MAIN, ...((await exists(RUNES)) ? [RUNES] : [])]) {
      const text = await source(file);
      assert.ok(!/\bWebAssembly\.\w+\(/.test(text), `${file} calls WebAssembly`);
      assert.ok(!/\bindexedDB\.\w+\(/.test(text), `${file} calls indexedDB`);
    }
  });

  it('never touches the DOM itself — Svelte owns it, this binding does not', async () => {
    for (const file of [...MAIN, ...((await exists(RUNES)) ? [RUNES] : [])]) {
      const text = await source(file);
      assert.ok(!/\bdocument\.\w+\(/.test(text), `${file} calls document`);
      assert.ok(!/\bwindow\.\w+\(/.test(text), `${file} calls window`);
    }
  });

  it('keeps the main entry importable on Svelte 4 — no svelte/reactivity, no internals', async () => {
    for (const file of MAIN) {
      const specifiers = staticSpecifiers(await source(file));
      assert.ok(
        !specifiers.some(
          (specifier) =>
            specifier === 'svelte/reactivity' || specifier.startsWith('svelte/internal'),
        ),
        `${file} statically imports a Svelte-5-only module (${specifiers.join(', ')}) — the compat entry would not load on Svelte 4`,
      );
    }
  });

  it('builds the runes entry on svelte/reactivity and the compiled runtime', async () => {
    if (!(await exists(RUNES))) return; // Svelte 4 build: the module does not ship at all
    const specifiers = staticSpecifiers(await source(RUNES));
    assert.ok(
      specifiers.includes('svelte/reactivity'),
      'the runes entry is the createSubscriber bridge — it must import it',
    );
    assert.ok(
      specifiers.some((specifier) => specifier.startsWith('svelte/internal')),
      'compiled rune output runs on the Svelte client runtime',
    );
    assert.ok(
      !specifiers.includes('@blaze-cache/core'),
      'core stays unreachable even on the runes entry',
    );
  });
});
