#!/usr/bin/env node
/**
 * Lockstep version check for the two release groups in this workspace.
 *
 * The `0.6.0` group ships as one unit: root `package.json`, the eight packages released
 * together (integration-core, react, next, vue, pinia, svelte, sveltekit, solid) and
 * `INTEGRATION_CORE_VERSION` in integration-core's source must all carry the same version.
 * A file missed in a bump would publish a split group — a binding whose `workspace:*`
 * peer resolves to a different runtime version than the one it was tested against — and the
 * publish would not notice until a consumer installed it.
 *
 * The `0.5.0` line is frozen for the 0.6 releases: the nine existing packages plus
 * `Cargo.toml`'s workspace version and its two `[workspace.dependencies]` entries stay on
 * their own version and release independently (untagged, npm's `latest`).
 *
 * Run in CI (`pnpm check:versions`) and by the publish scripts before anything is
 * published. Exits non-zero on any drift.
 */
import { readFile } from 'node:fs/promises';
import process from 'node:process';

/** The group `pnpm publish` / `publish:beta` / `publish:rc` ships together. */
const RELEASE_GROUP = [
  'package.json',
  'packages/integration-core/package.json',
  'packages/react/package.json',
  'packages/next/package.json',
  'packages/vue/package.json',
  'packages/pinia/package.json',
  'packages/svelte/package.json',
  'packages/sveltekit/package.json',
  'packages/solid/package.json',
];

/** The nine packages frozen at 0.5.0 while the 0.6 line prereleases. */
const FROZEN_GROUP = [
  'packages/core/package.json',
  'packages/devtools/package.json',
  'packages/devtools-react/package.json',
  'packages/axios/package.json',
  'packages/fetch/package.json',
  'packages/ky/package.json',
  'packages/ofetch/package.json',
  'packages/react-query/package.json',
  'packages/swr/package.json',
];

async function jsonVersion(file) {
  const pkg = JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));
  return pkg.version;
}

async function collect(files) {
  return Promise.all(files.map(async (file) => ({ file, version: await jsonVersion(file) })));
}

function report(label, entries) {
  const versions = [...new Set(entries.map((e) => e.version))];
  console.log(`  ${label}: ${versions.join(', ')}`);
  return versions;
}

function fail(label, entries, versions) {
  console.error(`\n✖ ${label} is not on one version:`);
  for (const { file, version } of entries) {
    console.error(`    ${version.padEnd(16)} ${file}`);
  }
  console.error(
    versions.length > 1
      ? '\n  Every file in the group must carry the same version — align them and re-run.'
      : '\n  The group drifted from its expected version — align it and re-run.',
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------

const releaseEntries = await collect(RELEASE_GROUP);
releaseEntries.push({
  file: 'packages/integration-core/src/version.ts',
  version: (
    await readFile(new URL('../packages/integration-core/src/version.ts', import.meta.url), 'utf8')
  ).match(/INTEGRATION_CORE_VERSION = '([^']+)'/)?.[1],
});

const frozenEntries = await collect(FROZEN_GROUP);

// Cargo's workspace version and the two internal crate versions in [workspace.dependencies]
// move with the frozen line (RELEASING.md, "Version-bump PR").
const cargo = await readFile(new URL('../Cargo.toml', import.meta.url), 'utf8');
const workspaceVersion = cargo.match(/\[workspace\.package\].*?^version = "([^"]+)"/ms)?.[1];
const depVersions = [
  ...cargo.matchAll(/^blaze-cache-(?:core|wasm) = \{[^}]*version = "([^"]+)"/gm),
].map((m) => m[1]);
if (!workspaceVersion || depVersions.length !== 2) {
  console.error('✖ could not parse Cargo.toml workspace versions');
  process.exit(1);
}
frozenEntries.push(
  { file: 'Cargo.toml [workspace.package]', version: workspaceVersion },
  ...depVersions.map((version, i) => ({
    file: `Cargo.toml [workspace.dependencies] entry ${i + 1}`,
    version,
  })),
);

console.log('Version lockstep:');
const releaseVersions = report('0.6.0 group', releaseEntries);
const frozenVersions = report('0.5.0 line (frozen)', frozenEntries);

if (releaseVersions.length !== 1) fail('0.6.0 group', releaseEntries, releaseVersions);
if (frozenVersions.length !== 1) fail('0.5.0 line', frozenEntries, frozenVersions);

console.log(
  `✔ one version per group — 0.6.0 group at ${releaseVersions[0]}, frozen line at ${frozenVersions[0]}`,
);
