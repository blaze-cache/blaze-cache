#!/usr/bin/env node
/**
 * Build-time server-bundle gate for the Next example (0.6.0 roadmap, Stage 2 item 5):
 *
 *   "A build-time check fails if any server bundle imports `@blaze-cache/core` or
 *    `@blaze-cache/core/wasm` — the server may import only
 *    `@blaze-cache/integration-core/snapshot` and `@blaze-cache/core/shared`."
 *
 * ## What counts as a server bundle
 *
 * `next build` emits the whole server side under `.next/server`. But "emitted" is wider
 * than "imported": webpack also emits *lazy* chunks there for every dynamic `import()`,
 * and the provider's one dynamic import of `@blaze-cache/core` is effect-scoped by
 * design (it can only run on the client, after hydration). So the check walks the
 * server's **eager module graph** instead of every file on disk:
 *
 *   - start from the app entries (everything under `.next/server/app`) and the
 *     non-chunk runtime files,
 *   - follow literal `require('./…')` edges (how webpack emits static chunk loads),
 *
 * and scans only what that closure reaches. A dynamic import is compiled to a lazy
 * `c.e(id)` chunk load, not a literal require, so an effect-scoped import is outside
 * the closure by construction — while anything the server render can actually run is
 * inside it.
 *
 * ## What is flagged
 *
 *   1. A **module reference** to `@blaze-cache/core` (or `/wasm` and any other subpath)
 *      that is not `/shared` — a `require('…')` or a `from '…'`. A specifier inside a
 *      data string (Next's loadable manifest lists client chunks as
 *      `"… -> @blaze-cache/core"`) is not an import and is not flagged.
 *   2. `blaze_cache_wasm` — the wasm binary's glue and file name. Bundlers inline
 *      modules instead of keeping specifiers, so this is the marker that catches a
 *      bundled-in copy of the wasm-backed root; `@blaze-cache/core/shared` (the only
 *      core entry the server may reach) contains neither string.
 *
 * Non-vacuous: the eager graph must contain blaze-cache code at all (`[blaze-cache]`
 * message prefixes) before "no wasm in it" means anything.
 *
 * Run by the package's `build` script, right after `next build`:
 *
 *   pnpm --filter blaze-cache-example-next build
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const exampleDir = fileURLToPath(new URL('../', import.meta.url));
const serverDir = join(exampleDir, '.next', 'server');
const appDir = join(serverDir, 'app');

/** `require('@blaze-cache/core…')` / `from '@blaze-cache/core…'` — `/shared` excluded. */
const CORE_REFERENCE = /(?:\brequire\(\s*|\bfrom\s*)['"]@blaze-cache\/core(?!\/shared)[^'"]*['"]/;

/** The wasm binary's glue and file name: only reachable through core's wasm-backed root. */
const WASM_MARKER = /blaze_cache_wasm/;

/** Proof that blaze-cache code is really in the eager graph (its message prefixes). */
const BLAZE_PRESENT = /\[blaze-cache\]/;

/** Every `.js` file under `dir`, recursively. */
function* jsFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* jsFiles(path);
    else if (entry.name.endsWith('.js')) yield path;
  }
}

/** Literal relative requires in a file — webpack's static chunk-load syntax. */
function literalRequires(text) {
  return [...text.matchAll(/\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((match) => match[1]);
}

/** Resolves a require specifier the way webpack emitted it: exact, or with `.js`. */
function resolveSpecifier(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.js`, join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

/** The eager module graph: entries plus everything they literally require, transitively. */
function eagerGraph() {
  const files = [...jsFiles(serverDir)];
  const entries = files.filter(
    (file) => file.startsWith(appDir) || !file.startsWith(join(serverDir, 'chunks')),
  );

  const eager = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (eager.has(file)) continue;
    eager.add(file);
    for (const specifier of literalRequires(readFileSync(file, 'utf8'))) {
      const resolved = resolveSpecifier(file, specifier);
      if (resolved !== undefined) queue.push(resolved);
    }
  }
  return { eager, emitted: files.length };
}

/** A short window around the first match, for a message someone can act on. */
function snippet(text, match) {
  const from = Math.max(0, match.index - 60);
  return `${text.slice(from, match.index + match[0].length + 60)}…`.replace(/\s+/g, ' ');
}

if (!statSync(appDir, { throwIfNoEntry: false })?.isDirectory()) {
  console.error(
    `server-bundle check FAILED\n\n  ✖ ${appDir} does not exist — run \`next build\` first.`,
  );
  process.exit(1);
}

const { eager, emitted } = eagerGraph();
const violations = [];
let blazeSeen = false;

for (const file of eager) {
  const text = readFileSync(file, 'utf8');
  if (BLAZE_PRESENT.test(text)) blazeSeen = true;
  for (const [marker, label] of [
    [CORE_REFERENCE, '@blaze-cache/core (anything but /shared)'],
    [WASM_MARKER, 'blaze_cache_wasm (the wasm binary)'],
  ]) {
    const match = marker.exec(text);
    if (match !== null) {
      violations.push({ file: relative(exampleDir, file), label, snippet: snippet(text, match) });
    }
  }
}

if (!blazeSeen) {
  violations.push({
    file: '(the whole eager graph)',
    label: 'no blaze-cache code at all',
    snippet:
      'the "no wasm on the server" result would be vacuous — the bridge or the provider is no longer in the server render path',
  });
}

if (violations.length > 0) {
  console.error('server-bundle check FAILED\n');
  for (const violation of violations) {
    console.error(`  ✖ ${violation.file} reaches ${violation.label}`);
    console.error(`      …${violation.snippet}`);
  }
  console.error(
    '\nThe server may import only @blaze-cache/integration-core/snapshot and\n' +
      '@blaze-cache/core/shared (0.6.0 roadmap, Stage 2 item 5). Reach the wasm-backed\n' +
      "root from client code only — behind a `'use client'` boundary, and behind\n" +
      '`next/dynamic({ ssr: false })` when the import would otherwise be server-rendered.',
  );
  process.exit(1);
}

console.log(
  `server-bundle check passed: ${eager.size} eager of ${emitted} emitted server module(s), ` +
    'no @blaze-cache/core root reference and no wasm marker',
);
