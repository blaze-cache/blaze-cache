/**
 * The dual-instance guard.
 *
 * `@blaze-cache/integration-core` is a **peerDependency** of every binding so a bundler
 * dedupes it, but nothing stops two physical copies from landing in one graph (a stray
 * `npm install`, a vendored copy, a lockfile drift). Two copies would each build their own
 * `WeakMap` of per-cache multiplexers and their own snapshot overlay, so a binding and its
 * devtools would silently listen through different registries and diverge on which records
 * are "restored".
 *
 * At module init the package registers `{ version, instance }` under a well-known global
 * symbol. A second copy — any copy whose module instance differs, whether or not the
 * version matches — throws immediately with an actionable message instead of degrading
 * quietly.
 *
 * The registration lives in its own module so `/snapshot` (server-safe) and `/testing` can
 * share it without pulling the runtime in.
 *
 * @packageDocumentation
 */

/** The version this build reports. Kept in step with `package.json` by a unit test. */
export const INTEGRATION_CORE_VERSION = '0.6.0-beta.1';

/**
 * The global registry key. `Symbol.for` (not `Symbol`) so two copies of the package —
 * loaded in different module registries, or in different realms that share a global —
 * still meet at the same property.
 */
const GLOBAL_KEY = Symbol.for('blaze-cache.integration-core');

/**
 * This module instance's identity. Unlike the version, it is unique per physical copy:
 * two copies at the *same* version still split the listener registry, so they must still
 * be reported.
 */
const INSTANCE: unique symbol = Symbol('blaze-cache.integration-core.instance');

/** What a copy writes into the global registry. */
export interface IntegrationCoreRegistration {
  version: string;
  instance: symbol;
}

function registry(): Record<PropertyKey, unknown> {
  return globalThis as unknown as Record<PropertyKey, unknown>;
}

/**
 * Registers this copy, or throws when another one already did.
 *
 * Exported (rather than inlined at module scope) so the failure mode is unit-testable:
 * a test can register a foreign version/instance and assert the throw without needing two
 * physical installs.
 *
 * @param version - the version to register. Defaults to {@link INTEGRATION_CORE_VERSION}.
 * @param instance - the module-instance token. Defaults to this copy's token.
 * @throws Error when a differing copy is already registered.
 */
export function assertSingleInstance(
  version: string = INTEGRATION_CORE_VERSION,
  instance: symbol = INSTANCE,
): void {
  const root = registry();
  const existing = root[GLOBAL_KEY] as IntegrationCoreRegistration | undefined;

  if (existing === undefined) {
    root[GLOBAL_KEY] = Object.freeze({ version, instance });
    return;
  }
  if (existing.version === version && existing.instance === instance) return;

  throw new Error(
    `[blaze-cache] @blaze-cache/integration-core@${version} was loaded alongside ` +
      `@blaze-cache/integration-core@${existing.version} — two copies of the package are ` +
      `in one graph. Each copy owns its own per-cache listener multiplexer and snapshot ` +
      `overlay, so bindings would silently diverge. Deduplicate it: declare ` +
      `\`@blaze-cache/integration-core\` as a peerDependency (never a direct dependency) and ` +
      `check \`pnpm ls @blaze-cache/integration-core --depth Infinity\` shows a single copy ` +
      `in each binding's graph.`,
  );
}

/** Reads the current registration, for diagnostics and tests. */
export function integrationCoreRegistration(): IntegrationCoreRegistration | undefined {
  const found = registry()[GLOBAL_KEY] as IntegrationCoreRegistration | undefined;
  return found === undefined ? undefined : { ...found };
}

// Register when this module loads. It is reached from the runtime entry point (`.`), which
// every binding imports as a peer dependency, so a second physical copy anywhere in a
// binding's graph is caught at import time. The leaf entry points (`/snapshot`, `/testing`)
// deliberately stay importable without it: `/snapshot` must run on a server that has no
// binding, and the guard's job is to catch a divergent *runtime*, which can only appear
// alongside one.
assertSingleInstance();
