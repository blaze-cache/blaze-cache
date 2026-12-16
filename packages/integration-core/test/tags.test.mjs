/**
 * The tag hierarchy: segments are validated, membership needs a boundary, and a purge
 * can never reach outside its own branch.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TAG_SEPARATOR,
  childTag,
  isUnderTag,
  makeTag,
  purgeFramework,
  purgeKind,
  tagsUnder,
} from '@blaze-cache/integration-core';

import { makeCache } from './support.mjs';

describe('makeTag / childTag', () => {
  it('joins segments into a path', () => {
    assert.equal(TAG_SEPARATOR, ':');
    assert.equal(makeTag('react'), 'react');
    assert.equal(makeTag('react', 'next', 'route'), 'react:next:route');
    assert.equal(childTag('react:next', 'route'), 'react:next:route');
  });

  it('rejects a segment that would make the hierarchy ambiguous', () => {
    assert.throws(() => makeTag(), RangeError);
    assert.throws(() => makeTag(''), TypeError);
    assert.throws(() => makeTag('a:b'), TypeError); // == makeTag('a', 'b') if allowed
    assert.throws(() => makeTag('a', 'b:c'), TypeError);
    assert.throws(() => makeTag('a\0'), TypeError);
    assert.throws(() => childTag('', 'route'), TypeError);
    assert.throws(() => childTag('react', ''), TypeError);
    assert.throws(() => childTag('react', 'a:b'), TypeError);
    assert.throws(() => childTag('react\0', 'route'), TypeError);
    // A full path may contain separators — only segments may not.
    assert.equal(childTag('react:next', 'route'), 'react:next:route');
  });
});

describe('isUnderTag', () => {
  it('requires a segment boundary, not a string prefix', () => {
    assert.ok(isUnderTag('react', 'react'));
    assert.ok(isUnderTag('react:next', 'react'));
    assert.ok(isUnderTag('react:next:route', 'react'));
    assert.ok(!isUnderTag('reactx', 'react'), 'a look-alike name is not a child');
    assert.ok(!isUnderTag('react:nextx', 'react:next'));
    assert.ok(!isUnderTag('react', 'react:next'), 'a child never reaches up to its parent');
    assert.ok(!isUnderTag('', 'react'));
  });

  it('filters a tag list to one branch', () => {
    const tags = ['react', 'react:next', 'react:next:route', 'reactx', 'vue'];
    assert.deepEqual(tagsUnder(tags, 'react:next'), ['react:next', 'react:next:route']);
    assert.deepEqual(tagsUnder(tags, 'react'), ['react', 'react:next', 'react:next:route']);
    assert.deepEqual(tagsUnder(tags, 'vue'), ['vue']);
    assert.deepEqual(tagsUnder(tags, 'solid'), []);
    assert.throws(() => tagsUnder(tags, ''), TypeError);
  });
});

describe('purgeKind', () => {
  const seed = async () => {
    const cache = await makeCache();
    cache.set('a', { id: 'a' }, { tags: ['react'] });
    cache.set('b', { id: 'b' }, { tags: ['react', 'react:next'] });
    cache.set('c', { id: 'c' }, { tags: ['react', 'react:next', 'react:next:route'] });
    cache.set('d', { id: 'd' }, { tags: ['reactx'] });
    cache.set('e', { id: 'e' }, { tags: ['vue'] });
    return cache;
  };

  it('purging a branch takes its descendants and nothing else', async () => {
    const cache = await seed();
    const removed = purgeKind(cache, 'react:next');
    assert.deepEqual([...removed].sort(), ['b', 'c']);
    assert.ok(cache.has('a'), 'purging a child must not touch its parent');
    assert.ok(cache.has('d'), 'purging react:next must not touch the look-alike reactx');
    assert.ok(cache.has('e'), 'purging react:next must not touch an unrelated framework');
  });

  it('purging the root takes every descendant but still spares look-alikes', async () => {
    const cache = await seed();
    const removed = purgeKind(cache, 'react');
    assert.deepEqual([...removed].sort(), ['a', 'b', 'c']);
    assert.ok(cache.has('d'), 'reactx is not under react');
    assert.ok(cache.has('e'), 'an unrelated framework must survive a react purge');
  });

  it('purging a leaf removes only the leaf', async () => {
    const cache = await seed();
    assert.deepEqual(purgeKind(cache, 'react:next:route'), ['c']);
    assert.ok(cache.has('b'), 'purging a leaf must not remove its parent');
    assert.ok(cache.has('a'));
  });

  it('is a no-op on an empty match and on an unknown kind', async () => {
    const cache = await seed();
    assert.deepEqual(purgeKind(cache, 'solid'), []);
    assert.deepEqual(purgeKind(cache, 'react:solid'), []);
    assert.equal(cache.keys().length, 5);
    assert.throws(() => purgeKind(cache, ''), TypeError);
    assert.throws(() => purgeKind(cache, 'react\0'), TypeError);
  });

  it('purgeFramework is the root-level alias', async () => {
    const cache = await seed();
    const removed = purgeFramework(cache, 'react');
    assert.deepEqual([...removed].sort(), ['a', 'b', 'c']);
    assert.deepEqual(cache.keys().sort(), ['d', 'e']);
  });
});
