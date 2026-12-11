#!/usr/bin/env node
/**
 * Release guard: verify that the `sbom.cdx.json` attached to a GitHub release matches one
 * regenerated from the same tree.
 *
 * Immutable releases freeze a release's assets at publish time, so the BOM has to be
 * attached while the release is still a draft (see RELEASING.md). This script is what the
 * `sbom.yml` workflow runs after publish: it regenerates the BOM from the tag checkout and
 * compares it with the asset on the release.
 *
 * Two fields are volatile by design and ignored: `serialNumber` (a fresh UUID per run) and
 * `metadata.timestamp` (generation time). Everything else — the root component version, the
 * component set and every integrity/checksum hash — must be identical; a difference means
 * the attached asset is stale or was generated from different lockfiles. Keys are sorted
 * before comparing so key order alone can never mask or fake a difference.
 *
 * Usage: node scripts/compare-sbom.mjs <attached.json> <regenerated.json>
 * Exit codes: 0 match, 1 mismatch, 2 usage or parse error.
 */
import { readFile } from 'node:fs/promises';
import process from 'node:process';

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

async function load(path) {
  const bom = JSON.parse(await readFile(path, 'utf8'));
  delete bom.serialNumber;
  if (bom.metadata) delete bom.metadata.timestamp;
  return sortKeys(bom);
}

function describe(bom, fallback) {
  const root = bom.metadata?.component?.version ?? '?';
  const count = Array.isArray(bom.components) ? bom.components.length : '?';
  return `${count} components, root ${root}${root === '?' ? ` (${fallback})` : ''}`;
}

const [attachedPath, regeneratedPath] = process.argv.slice(2);
if (!attachedPath || !regeneratedPath) {
  process.stderr.write('usage: node compare-sbom.mjs <attached.json> <regenerated.json>\n');
  process.exitCode = 2;
} else {
  try {
    const [attached, regenerated] = await Promise.all([load(attachedPath), load(regeneratedPath)]);
    if (JSON.stringify(attached) === JSON.stringify(regenerated)) {
      console.log(`SBOM verified: ${describe(regenerated, regeneratedPath)} match.`);
    } else {
      console.error(`SBOM mismatch: the asset on the release does not match ${regeneratedPath}.`);
      console.error(`  attached:    ${describe(attached, attachedPath)}`);
      console.error(`  regenerated: ${describe(regenerated, regeneratedPath)}`);
      console.error('The attached BOM is stale or came from different lockfiles.');
      console.error(
        'Regenerate it at the release tag (`pnpm generate:sbom`) and re-attach before publishing.',
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Could not compare SBOMs: ${error.message}`);
    process.exitCode = 2;
  }
}
