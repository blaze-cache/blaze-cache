#!/usr/bin/env node
/**
 * The server-bundle gate for examples/sveltekit, run as the second half of `pnpm build`.
 *
 * SvelteKit ships ONE server graph per deployment, and this example's contract is that
 * it renders without wasm and without IndexedDB: the server half of the app may only
 * reach `@blaze-cache/integration-core/snapshot` / `@blaze-cache/core/shared` (the
 * server-safe surface), while `createBlazeKitCache` — the dynamic `import` of core that
 * stands up wasm and IDB — stays a browser-only line in `$lib/blaze.ts`.
 *
 * What it checks, over the eager server graph (`entries/**` + the top-level manifests,
 * following relative and `@blaze-cache/*` edges wherever they lead):
 *
 *   1. no `blaze_cache_wasm` and no `indexedDB` anywhere in the server output;
 *   2. no static import of an unsafe `@blaze-cache/*` package — only `/shared` and
 *      `/snapshot` entry points are allowed (a bare core import would mean Vite
 *      externalised the package and the dynamic import can no longer be proven dead);
 *   3. the walk actually sees blaze code (non-vacuous): the `[blaze-cache]` log
 *      markers must be present, so an empty output directory fails instead of passing.
 *
 * Like next's gate: the built files are the artifact, not the sources — this is what a
 * deployment would evaluate.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(here, '../.svelte-kit/output/server');

if (!existsSync(serverRoot)) {
  console.error(`blaze-cache example: no server output at ${serverRoot} — run vite build first`);
  process.exit(1);
}

/** Server-safe entry points: server code may hold only these. */
const isAllowedBare = (specifier) =>
  specifier.endsWith('/shared') || specifier.endsWith('/snapshot');

const errors = [];
const files = new Set();

const listFiles = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
};

/**
 * Bare specifier -> real file, by walking `node_modules` from the importing file and
 * applying the package's `exports` map (or `main`) — `require.resolve` would throw on
 * import-only packages. Only `@blaze-cache/*` packages are ever resolved; other bare
 * specifiers (svelte, node: builtins, kit internals) are not part of this contract.
 */
function resolveBlazeFile(specifier, fromDir) {
  const head = specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');
  const rest = specifier.slice(head.length); // '', '/shared', '/snapshot', …
  let dir = fromDir;
  for (;;) {
    const pkgRoot = join(dir, 'node_modules', head);
    if (!existsSync(pkgRoot)) {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
    const exportsMap = pkg.exports;
    let rel;
    if (exportsMap && typeof exportsMap === 'object') {
      const key = rest === '' ? '.' : `./${rest.slice(1)}`;
      const target = exportsMap[key] ?? exportsMap['.'];
      const value = Array.isArray(target) ? target[0] : target;
      rel =
        typeof value === 'object' && value !== null
          ? (value.default ?? value.import ?? value.require)
          : value;
    } else {
      rel = rest === '' ? (pkg.main ?? 'index.js') : `.${rest}`;
    }
    if (typeof rel !== 'string') return null;
    const base = resolve(pkgRoot, rel);
    for (const candidate of [base, `${base}.js`, join(base, 'index.js')]) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
}

/** Every `from "x"`, `import "x"` and literal `import("x")` in a built module. */
function edgesOf(source) {
  // Built output may keep doc comments, and ours are full of import-shaped examples
  // (`import { blazeStore } from '@blaze-cache/svelte'`) — reading those as edges would
  // walk into node_modules on a comment and fail the build for code that never runs.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const specifiers = new Set();
  for (const match of code.matchAll(/(?:\bfrom|\bimport)\s*(?:\(\s*)?['"]([^'"]+)['"]/g)) {
    specifiers.add(match[1]);
  }
  return specifiers;
}

function enqueue(file) {
  if (files.has(file)) return;
  files.add(file);
  const source = readFileSync(file, 'utf8');
  // Comments are stripped before every scan — a doc example that *mentions* wasm or
  // IndexedDB is not code that runs on the server.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const fromDir = dirname(file);

  if (/\bblaze_cache_wasm\b/.test(code)) {
    errors.push(`${file}: server output references blaze_cache_wasm`);
  }
  if (/\bindexedDB\b/.test(code)) {
    errors.push(`${file}: server output references IndexedDB`);
  }

  for (const specifier of edgesOf(source)) {
    if (specifier.startsWith('.')) {
      const target = resolve(fromDir, specifier);
      if (existsSync(target)) enqueue(target);
      continue;
    }
    if (!specifier.startsWith('@blaze-cache')) continue;
    const target = resolveBlazeFile(specifier, fromDir);
    if (!isAllowedBare(specifier)) {
      errors.push(`${file}: static import of unsafe '${specifier}' in the server output`);
      if (target) enqueue(target); // keep walking — wasm deeper in the graph is the point
      continue;
    }
    if (target) enqueue(target);
    else errors.push(`${file}: cannot resolve allowed '${specifier}' to inspect it`);
  }
}

// Seeds: the eager graph is the routes plus the top-level manifests; `chunks/` is
// reached through their relative edges, and a stray unimported file would not ship.
for (const file of listFiles(join(serverRoot, 'entries'))) {
  if (file.endsWith('.js')) enqueue(file);
}
for (const entry of readdirSync(serverRoot)) {
  if (entry.endsWith('.js')) enqueue(join(serverRoot, entry));
}

if (files.size === 0) {
  errors.push('the server walk visited no files — nothing was inspected');
}

// Non-vacuous: the blaze code must actually be in the graph (the package's log
// markers ride along in the facade, layout and snapshot chunks).
const markerCount = listFiles(serverRoot)
  .filter((file) => file.endsWith('.js'))
  .reduce(
    (total, file) => total + (readFileSync(file, 'utf8').match(/\[blaze-cache\]/g) ?? []).length,
    0,
  );
if (markerCount === 0) {
  errors.push('no [blaze-cache] markers in the server output — the check inspected an empty graph');
}

if (errors.length > 0) {
  console.error('blaze-cache example: server bundle is not server-safe:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `server bundle clean: ${files.size} file(s) walked, ${markerCount} blaze marker(s), no wasm, no IndexedDB`,
);
