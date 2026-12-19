/**
 * The dual-instance guard: one physical copy per graph, or a loud failure.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import {
  INTEGRATION_CORE_VERSION,
  assertSingleInstance,
  integrationCoreRegistration,
} from '@blaze-cache/integration-core';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

describe('INTEGRATION_CORE_VERSION', () => {
  it('matches package.json — the version a bundler resolves must be the version we report', () => {
    assert.equal(INTEGRATION_CORE_VERSION, pkg.version);
    assert.match(INTEGRATION_CORE_VERSION, /^\d+\.\d+\.\d+/);
  });

  it('is the version registered in the global registry on import', () => {
    const registration = integrationCoreRegistration();
    assert.ok(registration, 'importing the package must register it');
    assert.equal(registration.version, INTEGRATION_CORE_VERSION);
    assert.equal(typeof registration.instance, 'symbol');
    assert.ok(Object.isFrozen(globalThis[Symbol.for('blaze-cache.integration-core')]));
    assert.deepEqual(integrationCoreRegistration(), registration, 'reads must not mutate it');
  });

  it('is exported from the runtime entry point only as data — no side effects beyond the guard', () => {
    assert.equal(typeof assertSingleInstance, 'function');
  });
});

describe('assertSingleInstance', () => {
  it('accepts a re-registration of the very same copy', () => {
    const { instance } = integrationCoreRegistration();
    assert.doesNotThrow(() => assertSingleInstance(INTEGRATION_CORE_VERSION, instance));
    assert.doesNotThrow(() => assertSingleInstance()); // the defaults are this copy
  });

  it('throws when a second copy at the same version is loaded', () => {
    assert.throws(
      () => assertSingleInstance(INTEGRATION_CORE_VERSION, Symbol('another-copy')),
      (error) => {
        assert.match(error.message, /two copies of the package are in one graph/);
        assert.match(error.message, /peerDependency/);
        assert.match(error.message, /pnpm ls @blaze-cache\/integration-core/);
        return true;
      },
    );
  });

  it('throws when a second copy at a different version is loaded', () => {
    assert.throws(
      () => assertSingleInstance('9.9.9', Symbol('stray-copy')),
      (error) => {
        assert.match(error.message, /@blaze-cache\/integration-core@9\.9\.9/);
        // The message names this copy's version too — read from the package, not pinned.
        const escaped = INTEGRATION_CORE_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(error.message, new RegExp(`@blaze-cache/integration-core@${escaped}`));
        return true;
      },
    );
  });

  it('leaves the original registration untouched after a rejected attempt', () => {
    assert.throws(() => assertSingleInstance('9.9.9', Symbol('stray-copy')));
    assert.equal(integrationCoreRegistration().version, INTEGRATION_CORE_VERSION);
  });
});
