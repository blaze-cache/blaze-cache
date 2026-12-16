/**
 * Key encoding: injectivity, round-tripping and NUL-safety.
 *
 * The naive `parts.join(':')` is not injective, and a key that silently collides with
 * another one is the kind of bug that shows up months later as "the wrong user's data".
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { makeStamp, parseKey, resolveKey } from '@blaze-cache/integration-core';

describe('resolveKey', () => {
  it('is injective: parts containing the separator never collide', () => {
    assert.notEqual(resolveKey(['a:b', 'c']), resolveKey(['a', 'b', 'c']));
    assert.notEqual(resolveKey(['a', 'b:c']), resolveKey(['a', 'b', 'c']));
    assert.notEqual(resolveKey(['a', 'b:c', 'd']), resolveKey(['a:b', 'c', 'd']));
    assert.notEqual(resolveKey(['a\\', 'b']), resolveKey(['a', '\\b']));
  });

  it('is readable for the common case', () => {
    assert.equal(resolveKey(['react', 'user', 42]), 'react:user:42');
    assert.equal(resolveKey(['v', 2]), 'v:2');
    assert.equal(resolveKey(['v', '2']), 'v:2'); // documented collapse: String(2) === '2'
    assert.equal(resolveKey([true]), 'true');
  });

  it('round-trips string parts exactly and survives the encode/decode cycle', () => {
    const strings = ['react', 'user', '', 'a:b', 'a\\b', 'a\0b', 'x:y\\z', '\\:', ':'];
    assert.deepEqual(parseKey(resolveKey(strings)), strings);

    // Numbers and booleans stringify on the way in (documented collapse), so the invariant
    // for mixed parts is a stable key, not a typed round trip.
    const mixed = ['react', 'user', 42, false, 'a:b'];
    assert.equal(resolveKey(parseKey(resolveKey(mixed))), resolveKey(mixed));
  });

  it('never emits a raw NUL', () => {
    const key = resolveKey(['a\0b', 'c\0', '\0']);
    assert.ok(!key.includes('\0'), `key still contains a raw NUL: ${JSON.stringify(key)}`);
    assert.ok(key.includes('\\0'));
    assert.deepEqual(parseKey(key), ['a\0b', 'c\0', '\0']);
  });

  it('is stable: resolveKey(parseKey(key)) === key for its own output', () => {
    for (const parts of [['a'], ['a', 'b'], ['a:b', 'c'], ['\\'], ['\0x']]) {
      const key = resolveKey(parts);
      assert.equal(resolveKey(parseKey(key)), key);
    }
  });

  it('decodes foreign keys verbatim instead of corrupting them', () => {
    assert.deepEqual(parseKey('a\\qb'), ['a\\qb']); // an escape this build never produces
    assert.deepEqual(parseKey(''), []);
    assert.deepEqual(parseKey('plain'), ['plain']);
    assert.deepEqual(parseKey('a::b'), ['a', '', 'b']);
  });

  it('rejects input that would make a key unreadable', () => {
    assert.throws(() => resolveKey([]), RangeError);
    assert.throws(() => resolveKey('react'), TypeError);
    assert.throws(() => resolveKey([null]), TypeError);
    assert.throws(() => resolveKey([undefined]), TypeError);
    assert.throws(() => resolveKey([{}]), TypeError);
    assert.throws(() => resolveKey([Symbol('x')]), TypeError);
    assert.throws(() => resolveKey([NaN]), RangeError);
    assert.throws(() => resolveKey([Infinity]), RangeError);
    assert.throws(() => resolveKey(['ok', NaN]), RangeError);
    assert.throws(() => parseKey(42), TypeError);
  });
});

describe('makeStamp', () => {
  const defaults = { ttlMs: 60_000, tags: ['react', 'react:user'] };

  it('applies defaults verbatim', () => {
    assert.deepEqual(makeStamp(defaults), { ttlMs: 60_000, tags: ['react', 'react:user'] });
    assert.deepEqual(makeStamp({}), { ttlMs: undefined, tags: [] });
  });

  it('overrides the TTL and unions the tags', () => {
    assert.deepEqual(makeStamp(defaults, { ttlMs: 5_000, tags: ['react:user', 'x'] }), {
      ttlMs: 5_000,
      tags: ['react', 'react:user', 'x'], // defaults first, deduplicated in first-seen order
    });
    assert.equal(
      makeStamp(defaults, { tags: ['y'] }).ttlMs,
      60_000,
      'an absent TTL keeps the default',
    );
  });

  it('treats an explicit undefined TTL as "keep the default"', () => {
    assert.equal(makeStamp(defaults, { ttlMs: undefined }).ttlMs, 60_000);
  });

  it('rejects a TTL and tags core would silently misread', () => {
    assert.throws(() => makeStamp({ ttlMs: 'soon' }), TypeError);
    assert.throws(() => makeStamp({ ttlMs: NaN }), TypeError);
    assert.throws(() => makeStamp({ tags: [''] }), TypeError);
    assert.throws(() => makeStamp({ tags: ['a', 1] }), TypeError);
    assert.throws(() => makeStamp({ tags: 'react' }), TypeError);
    assert.throws(() => makeStamp({ tags: ['a\0'] }), TypeError);
  });
});
