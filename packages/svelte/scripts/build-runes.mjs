#!/usr/bin/env node
/**
 * Builds the runes module (`src/*.svelte.ts`) into `dist/*.svelte.js`.
 *
 * Two things `tsc` cannot do for us:
 *
 *   1. **Type stripping** — `node:module`'s `stripTypeScriptTypes` (Node >= 22.13; CI
 *      and the `engines` floor run 24) removes the annotations in memory.
 *   2. **Rune compilation** — svelte's `compileModule` rewrites `$state.raw(...)` into
 *      the runtime calls. Raw is the point: `$state.raw(x)` compiles to `$.state(x)`
 *      (a plain source), while plain `$state(x)` compiles to `$.state($.proxy(x))` —
 *      the deep-proxy that would hand templates a copy of the cached object instead of
 *      the cache's live reference.
 *
 * `tsc` still owns this module's declarations: the script runs `tsconfig.runes.json`
 * (declaration-only) first, and only when the installed Svelte provides `compileModule`
 * — Svelte 4 has neither runes nor that API, so on that line the module simply does not
 * ship (its tests skip with it, and `/runes` is documented as a Svelte 5 surface).
 *
 * Runs as the second half of `pnpm build`, where `tsc` is on the script PATH.
 */
import { spawnSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { stripTypeScriptTypes } from 'node:module';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// `stripTypeScriptTypes` is still flagged experimental; its one-time warning would land
// in every build log without carrying anything a reader can act on.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning).includes('stripTypeScriptTypes')) return undefined;
  return emitWarning.call(process, warning, ...rest);
};

const { compileModule } = await import('svelte/compiler');
if (typeof compileModule !== 'function') {
  console.log(
    '[svelte] installed Svelte has no compileModule (4.x) — the runes module ships on Svelte 5 only, skipping.',
  );
  process.exit(0);
}

// Declarations first: a failing type pass must not leave fresh JavaScript behind.
const declarations = spawnSync('tsc', ['-p', 'tsconfig.runes.json'], {
  cwd: packageRoot,
  stdio: 'inherit',
});
if (declarations.status !== 0) process.exit(declarations.status ?? 1);

const srcDir = join(packageRoot, 'src');
const outDir = join(packageRoot, 'dist');
const modules = (await readdir(srcDir)).filter((name) => name.endsWith('.svelte.ts'));

for (const name of modules) {
  const source = await readFile(join(srcDir, name), 'utf8');
  const stripped = stripTypeScriptTypes(source, { mode: 'strip' });
  const { js, warnings } = compileModule(stripped, { filename: name });
  for (const warning of warnings) console.warn(`[svelte] ${name}: ${warning.message}`);
  await writeFile(join(outDir, name.replace(/\.ts$/, '.js')), js.code);
}

console.log(`[svelte] compiled ${modules.length} runes module(s) into dist/`);
