/**
 * The tag hierarchy every binding writes and purges against.
 *
 * Tags form a path, not a flat set:
 *
 * ```text
 * react                 ← framework (shared across a framework's bindings)
 * react:next            ← binding
 * react:next:route      ← feature
 * ```
 *
 * The rules that fall out of the path shape:
 *
 * * **A feature tag never escapes its parent binding.** `purgeKind(cache, 'react:next')`
 *   removes `react:next` *and* `react:next:route`, so purging the binding takes its
 *   features with it — but `purgeKind(cache, 'react:next:route')` never touches `react:next`
 *   itself. Purging a child cannot reach its parent, and purging a parent cannot spare its
 *   children.
 * * **Segments are validated.** `makeTag` rejects a `:` inside a segment, because
 *   `makeTag('a:b', 'c')` would produce the same string as `makeTag('a', 'b', 'c')` and the
 *   hierarchy would become ambiguous — the exact collision {@link purgeKind} exists to
 *   avoid.
 *
 * Purging is a bulk operation: it walks `keys()`/`tagsOf()` once to find the concrete tags
 * actually present, then hands them to `invalidateTags` in a single call. It never
 * guesses at tag names the cache does not hold.
 *
 * @packageDocumentation
 */

import type { BlazeCache } from '@blaze-cache/core';

/** The separator between tag levels. Deliberately the same character `resolveKey` uses. */
export const TAG_SEPARATOR = ':';

/** Rejects a segment that would make the hierarchy ambiguous. */
function assertSegment(segment: unknown, label: string): string {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new TypeError(
      `[blaze-cache] ${label} must be a non-empty string, got ${JSON.stringify(segment)}.`,
    );
  }
  if (segment.includes(TAG_SEPARATOR)) {
    throw new TypeError(
      `[blaze-cache] ${label} (${segment}) must not contain "${TAG_SEPARATOR}" — pass it as ` +
        `separate parts so the tag hierarchy stays unambiguous.`,
    );
  }
  if (segment.includes('\0')) {
    throw new TypeError(`[blaze-cache] ${label} must not contain a NUL character.`);
  }
  return segment;
}

/** Rejects a full tag path: levels may contain `:`, but emptiness and NUL still fail. */
function assertPath(path: unknown, label: string): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError(
      `[blaze-cache] ${label} must be a non-empty tag path, got ${JSON.stringify(path)}.`,
    );
  }
  if (path.includes('\0')) {
    throw new TypeError(`[blaze-cache] ${label} must not contain a NUL character.`);
  }
  return path;
}

/**
 * Joins validated segments into one tag path.
 *
 * @example
 * ```ts
 * makeTag('react');                 // 'react'
 * makeTag('react', 'next', 'route'); // 'react:next:route'
 * ```
 *
 * @throws TypeError when a segment is empty or contains `TAG_SEPARATOR`.
 */
export function makeTag(...segments: string[]): string {
  if (segments.length === 0) {
    throw new RangeError('[blaze-cache] makeTag() needs at least one segment.');
  }
  let out = '';
  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) out += TAG_SEPARATOR;
    out += assertSegment(segments[i], `makeTag() segment ${i}`);
  }
  return out;
}

/**
 * `child` nested under `parent`: `childTag('react:next', 'route')` → `'react:next:route'`.
 *
 * @throws TypeError when either side is empty, contains NUL, or `feature` contains `:`.
 */
export function childTag(parent: string, feature: string): string {
  assertPath(parent, 'childTag() parent');
  assertSegment(feature, 'childTag() feature');
  return `${parent}${TAG_SEPARATOR}${feature}`;
}

/**
 * `true` when `tag` is `ancestor` itself or sits anywhere beneath it in the hierarchy.
 *
 * A plain prefix test is not enough: `isUnderTag('reactx', 'react')` must be `false`, or
 * purging `react` would also sweep up an unrelated `reactx` binding.
 *
 * @example
 * ```ts
 * isUnderTag('react', 'react');                       // true
 * isUnderTag('react:next:route', 'react');            // true
 * isUnderTag('react:next', 'react:next:route');       // false — a child never reaches up
 * isUnderTag('reactx', 'react');                      // false — not a path prefix
 * ```
 */
export function isUnderTag(tag: string, ancestor: string): boolean {
  if (tag === ancestor) return true;
  if (ancestor.length === 0 || tag.length <= ancestor.length) return false;
  if (!tag.startsWith(ancestor)) return false;
  return tag.charAt(ancestor.length) === TAG_SEPARATOR;
}

/**
 * The members of `tags` that sit at or below `kind`.
 *
 * Exported on its own so the hierarchy can be exercised without a cache: the purge path
 * uses exactly this predicate.
 *
 * @throws TypeError when `kind` is empty or contains NUL.
 */
export function tagsUnder(tags: readonly string[], kind: string): string[] {
  assertPath(kind, 'tagsUnder() kind');
  const out: string[] = [];
  for (const tag of tags) if (isUnderTag(tag, kind)) out.push(tag);
  return out;
}

/**
 * Removes every entry carrying `kind` or anything nested beneath it.
 *
 * Returns the keys that were actually removed — the same contract as
 * `cache.invalidateTags()`, so an empty array means nothing matched.
 *
 * @example
 * ```ts
 * // Cache holds: 'a' → [react], 'b' → [react:next], 'c' → [react:next:route], 'd' → [reactx]
 * purgeKind(cache, 'react');         // ['a', 'b', 'c'] — 'd' survives
 * purgeKind(cache, 'react:next');    // ['b', 'c']      — 'a' survives
 * purgeKind(cache, 'react:next:route'); // ['c']        — 'b' survives
 * ```
 *
 * @param kind - a full tag path (segments joined by `TAG_SEPARATOR`).
 * @throws TypeError when `kind` is empty or contains NUL.
 */
export function purgeKind<V>(cache: BlazeCache<V>, kind: string): string[] {
  assertPath(kind, 'purgeKind() kind');

  const matched = new Set<string>();
  for (const key of cache.keys()) {
    for (const tag of cache.tagsOf(key)) {
      if (isUnderTag(tag, kind)) matched.add(tag);
    }
  }
  if (matched.size === 0) return [];
  return cache.invalidateTags(...matched);
}

/**
 * Removes every entry written by `framework`, including all of its bindings and features.
 *
 * A thin, named alias for {@link purgeKind} at the root level — kept separate because
 * "drop everything this framework wrote" is the operation bindings actually reach for, and
 * it reads far better at the call site than a bare kind.
 *
 * @example
 * ```ts
 * purgeFramework(cache, 'react'); // every react:* tag, at every depth
 * ```
 *
 * @throws TypeError when `framework` is empty or contains NUL.
 */
export function purgeFramework<V>(cache: BlazeCache<V>, framework: string): string[] {
  return purgeKind(cache, framework);
}
