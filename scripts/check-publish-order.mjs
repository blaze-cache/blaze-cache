#!/usr/bin/env node
/**
 * Publish-order check for the fixed 0.6.0 group (0.6.0 roadmap, Release tooling).
 *
 * Topological `pnpm -r publish` is necessary but not sufficient: before any dependent
 * binding is published, `@blaze-cache/integration-core` must be resolvable on the npm
 * registry *at the group's version*. Otherwise a consumer installing the new bindings in
 * the window between the two publishes resolves the peer against an older runtime, and a
 * failed first publish would strand every dependent published behind it.
 *
 * The publish scripts run this between the two phases:
 *
 *   pnpm --filter @blaze-cache/integration-core publish [--tag ...]
 *   node scripts/check-publish-order.mjs [--tag ...]          ← this
 *   pnpm -r --filter '!@blaze-cache/integration-core' publish [--tag ...]
 *
 * Exits 0 once the registry packument carries the integration-core version (and, with
 * `--tag`, once that dist-tag points at it); exits 1 after `--timeout` seconds of
 * polling with an actionable message. The registry is read directly — no auth, no
 * npm cache — so the answer is what a consumer would get right now.
 */
import { readFile } from 'node:fs/promises';
import process from 'node:process';

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

const tag = option('--tag', null);
const timeoutMs = Number(option('--timeout', '120')) * 1000;
const intervalMs = 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pkg = JSON.parse(
  await readFile(new URL('../packages/integration-core/package.json', import.meta.url), 'utf8'),
);
const { name, version } = pkg;
const packumentUrl = `https://registry.npmjs.org/${encodeURIComponent(name)}`;

function describe(payload) {
  const versions = payload.versions ?? {};
  const hasVersion = Object.hasOwn(versions, version);
  const tagValue = tag ? payload['dist-tags']?.[tag] : undefined;
  return { hasVersion, tagValue };
}

const deadline = Date.now() + timeoutMs;
let lastError = 'no response yet';

for (;;) {
  try {
    const response = await fetch(packumentUrl, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      lastError = `registry answered ${response.status} for ${name}`;
    } else {
      const { hasVersion, tagValue } = describe(await response.json());
      if (tag && hasVersion && tagValue !== version) {
        lastError = `dist-tag ${tag} points at ${tagValue ?? '(missing)'}, expected ${version}`;
      } else if (hasVersion) {
        console.log(
          tag
            ? `✔ ${name}@${version} is resolvable on the registry with dist-tag ${tag}`
            : `✔ ${name}@${version} is resolvable on the registry`,
        );
        process.exit(0);
      } else {
        lastError = `${name}@${version} not in the packument yet`;
      }
    }
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
  }
  if (Date.now() >= deadline) break;
  await sleep(intervalMs);
}

console.error(
  `✖ publish-order check failed after ${Math.round(timeoutMs / 1000)}s: ${lastError}\n` +
    `  Dependent bindings were not published. Confirm ${name}@${version} landed on the\n` +
    `  registry (npm view ${name}@${version} version), then re-run the publish — already\n` +
    `  published versions are not re-uploaded, so the retry continues where it stopped.`,
);
process.exit(1);
