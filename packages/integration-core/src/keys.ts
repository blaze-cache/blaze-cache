/**
 * Stable, NUL-safe, namespaced cache keys and write stamps.
 *
 * A binding builds cache keys from pieces — a framework prefix, a resource name, an id —
 * and the naive `parts.join(':')` is **not injective**: `['a:b', 'c']` and `['a', 'b', 'c']`
 * both produce `a:b:c`, so two unrelated records silently share a slot. {@link resolveKey}
 * escapes the separator (and backslash, and NUL) inside every part, which makes the encoding
 * round-trip exactly and keeps the common case readable:
 *
 * ```ts
 * resolveKey(['react', 'user', 42]); // 'react:user:42'
 * resolveKey(['react:user', 42]);    // 'react\:user:42' — a different key
 * ```
 *
 * "NUL-safe" means the encoded key never contains a raw `\0`: keys cross the wasm boundary,
 * JSON, `localStorage` and IndexedDB indexes, all of which treat NUL as a terminator or an
 * error. A part that contains one is escaped to the two characters `\0`.
 *
 * @packageDocumentation
 */

/**
 * A value a key part may take. Numbers and booleans are stringified with `String`, so
 * `resolveKey(['v', 2])` is `'v:2'` and `resolveKey(['v', '2'])` is also `'v:2'` — an
 * intentional, documented collapse rather than a surprise.
 */
export type KeyPart = string | number | boolean;

/** The separator between key parts. Matches the `<binding>:<feature>` kind convention. */
const SEPARATOR = ':';

/** The escape character. Escaping it first is what keeps the other two escapes reversible. */
const BACKSLASH = '\\';

/**
 * Escapes one part so it can be joined unambiguously.
 *
 * Three characters are escaped: `\` (so a trailing escape cannot swallow the separator),
 * `:` (the separator itself) and NUL (which must never reach wasm or storage raw).
 */
function escapePart(part: string): string {
  let out = '';
  for (let i = 0; i < part.length; i += 1) {
    const ch = part.charAt(i);
    if (ch === BACKSLASH) out += '\\\\';
    else if (ch === SEPARATOR) out += '\\:';
    else if (ch === '\0') out += '\\0';
    else out += ch;
  }
  return out;
}

/**
 * The inverse of {@link escapePart}.
 *
 * An escape that this build never produces (a bare `\x` from a key written by something
 * other than `resolveKey`) is kept verbatim rather than dropped, so decoding a foreign key
 * degrades to a faithful copy instead of silently corrupting it.
 */
function unescapePart(part: string): string {
  let out = '';
  for (let i = 0; i < part.length; i += 1) {
    const ch = part.charAt(i);
    if (ch !== BACKSLASH) {
      out += ch;
      continue;
    }
    const next = part.charAt(i + 1);
    if (next === BACKSLASH) {
      out += BACKSLASH;
      i += 1;
    } else if (next === SEPARATOR) {
      out += SEPARATOR;
      i += 1;
    } else if (next === '0') {
      out += '\0';
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Joins `parts` into one unambiguous, NUL-free cache key.
 *
 * @example
 * ```ts
 * resolveKey(['react', 'user', 42]);   // 'react:user:42'
 * resolveKey(['react:user', 42]);      // 'react\:user:42'
 * resolveKey(['a\\b']);                // 'a\\\\b'
 * resolveKey(['a\0b']);                // 'a\\0b' — no raw NUL reaches the key
 * ```
 *
 * @param parts - at least one part; each a string, number or boolean.
 * @throws RangeError when `parts` is empty — a key with no parts is always a bug.
 * @throws TypeError when a part is not a string/number/boolean, or a number is not finite
 *   (`NaN` and `Infinity` stringify to themselves and would make the key unreadable).
 */
export function resolveKey(parts: readonly KeyPart[]): string {
  if (!Array.isArray(parts)) {
    throw new TypeError('[blaze-cache] resolveKey() expects an array of key parts.');
  }
  if (parts.length === 0) {
    throw new RangeError('[blaze-cache] resolveKey() needs at least one part.');
  }

  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as KeyPart;
    const type = typeof part;
    if (type !== 'string' && type !== 'number' && type !== 'boolean') {
      throw new TypeError(
        `[blaze-cache] resolveKey() part ${i} must be a string, number or boolean, got ${
          part === null ? 'null' : type
        }.`,
      );
    }
    if (type === 'number' && !Number.isFinite(part as number)) {
      throw new RangeError(
        `[blaze-cache] resolveKey() part ${i} must be a finite number, got ${String(part)}.`,
      );
    }
    if (i > 0) out += SEPARATOR;
    out += escapePart(type === 'string' ? (part as string) : String(part));
  }
  return out;
}

/**
 * Splits a key produced by {@link resolveKey} back into its parts.
 *
 * This is the exact inverse: `parseKey(resolveKey(parts))` deep-equals `parts` for every
 * input, and `resolveKey(parseKey(key)) === key` for every key `resolveKey` can produce.
 * Keys written by anything else decode best-effort (unknown escapes are kept verbatim).
 *
 * @throws TypeError when `key` is not a string.
 */
export function parseKey(key: string): string[] {
  if (typeof key !== 'string') {
    throw new TypeError('[blaze-cache] parseKey() expects a string.');
  }
  if (key === '') return [];

  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < key.length; i += 1) {
    const ch = key.charAt(i);
    if (ch === BACKSLASH) {
      const next = key.charAt(i + 1);
      if (next === BACKSLASH) {
        current += BACKSLASH;
        i += 1;
      } else if (next === SEPARATOR) {
        current += SEPARATOR;
        i += 1;
      } else if (next === '0') {
        current += '\0';
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === SEPARATOR) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * The defaults a binding declares once — its TTL and its tags — for every write it makes.
 */
export interface StampDefaults {
  /** Milliseconds until expiry. Absent means "never expires" (core's `undefined`/`0` rule). */
  ttlMs?: number;
  /** Tags every write carries, e.g. the framework tag and the binding tag. */
  tags?: readonly string[];
}

/**
 * The stamp handed to `cache.set(key, value, stamp)` — the defaults merged with the
 * call-site override.
 *
 * `ttlMs` is an *override*, not a merge: the call site wins outright when it supplies one.
 * `tags` is a *union*: the binding's tags are never dropped because a call site added its
 * own, which is what keeps a feature tag inside its parent binding's scope.
 */
export interface WriteStamp {
  /** `undefined` means "never expires" — exactly what `SetOptions.ttlMs` documents. */
  ttlMs: number | undefined;
  /** Defaults first, then the call-site additions, deduplicated in first-seen order. */
  tags: string[];
}

function collectTags(lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      throw new TypeError('[blaze-cache] makeStamp() tags must be an array of strings.');
    }
    for (const tag of list) {
      if (typeof tag !== 'string' || tag.length === 0) {
        throw new TypeError(
          `[blaze-cache] makeStamp() tags must be non-empty strings, got ${JSON.stringify(tag)}.`,
        );
      }
      if (tag.includes('\0')) {
        throw new TypeError('[blaze-cache] makeStamp() tags must not contain a NUL character.');
      }
      if (seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/**
 * Merges a binding's write defaults with a call site's override.
 *
 * @example
 * ```ts
 * const STAMP = { ttlMs: 60_000, tags: ['react', 'react:user'] };
 *
 * makeStamp(STAMP);                                  // { ttlMs: 60_000, tags: ['react', 'react:user'] }
 * makeStamp(STAMP, { ttlMs: 5_000, tags: ['react:user:42'] });
 * // { ttlMs: 5_000, tags: ['react', 'react:user', 'react:user:42'] }
 * ```
 *
 * @throws TypeError when a tag is not a non-empty string, or `ttlMs` is present but not a
 *   number. A non-numeric TTL is rejected rather than passed through, because core reads a
 *   `NaN`/string TTL as "never expires" and the entry would silently live forever.
 */
export function makeStamp(defaults: StampDefaults, override?: StampDefaults): WriteStamp {
  const ttlMs = override?.ttlMs !== undefined ? override.ttlMs : defaults.ttlMs;
  if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs))) {
    throw new TypeError(
      `[blaze-cache] makeStamp() ttlMs must be a finite number, got ${String(ttlMs)}.`,
    );
  }
  return {
    ttlMs,
    tags: collectTags([defaults.tags, override?.tags]),
  };
}
