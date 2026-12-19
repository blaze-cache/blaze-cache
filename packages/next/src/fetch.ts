'use client';

/**
 * `withBlazeFetch` — `@blaze-cache/fetch` with the Next tag hierarchy stamped on.
 *
 * Every response this wrapper stores carries the full path from the shared root down to
 * the route it belongs to:
 *
 * ```text
 * framework          ← one invalidateTags drops every framework's writes
 * next               ← …or just Next's
 * next:route         ← …or just route data (this is the revalidateTag-shaped one)
 * next:route:<route> ← …or one route's, when the wrapper was built with `route`
 * fetch              ← fetch's own pair, still present
 * get /api/todos     ← …down to a single resource
 * ```
 *
 * A caller's own `blazeCache.tags` are **appended to** that hierarchy, never substituted
 * for it — a per-request tag list cannot accidentally un-stamp `next:route`.
 *
 * This subpath exists separately from the package root because `@blaze-cache/fetch`
 * reaches `@blaze-cache/core`'s root for its key hashing: importing it from a *server*
 * module would pull the wasm-backed entry into a server bundle. Import it from client
 * code only (which is what `'use client'` here enforces).
 *
 * @example
 * ```ts
 * const fetch = withBlazeFetch(cache, { route: 'todos' });
 * const response = await fetch('/api/todos'); // tagged: framework, next, next:route, …
 * cache.invalidateTags('next:route');         // client-side revalidateTag('todos')
 * ```
 *
 * @packageDocumentation
 */

import { childTag } from '@blaze-cache/integration-core';
import {
  createBlazeFetch,
  type BlazeFetch,
  type BlazeFetchCacheLike,
  type BlazeFetchEffectiveInit,
  type BlazeFetchOptions,
  type BlazeFetchRequestOptions,
} from '@blaze-cache/fetch';

/** Options for {@link withBlazeFetch}: the fetch wrapper's, plus the route stamp. */
export interface WithBlazeFetchOptions extends BlazeFetchOptions {
  /**
   * The App Router route this wrapper serves (e.g. `'todos'`, `'todos/[id]'`). Appends
   * `next:route:<route>` to the stamped hierarchy, so `invalidateTags('next:route:todos')`
   * invalidates exactly this route's data — the `revalidateTag` shape, client-side.
   *
   * @throws TypeError when the route contains `:` — a segment separator would make the
   *   tag hierarchy ambiguous (`makeTag`'s rule); App Router's `[param]` segments are
   *   fine as they are.
   */
  route?: string;
}

/**
 * Wraps `cache` in a fetch that stamps the Next hierarchy onto every stored response.
 *
 * Everything `createBlazeFetch` does — freshness, `Cache-Control`, coalescing, `vary` —
 * is inherited unchanged; only tag resolution differs.
 */
export function withBlazeFetch(
  cache: BlazeFetchCacheLike,
  options: WithBlazeFetchOptions = {},
): BlazeFetch {
  const { route, ...fetchOptions } = options;

  const hierarchy: string[] = ['framework', 'next', 'next:route'];
  if (route !== undefined) hierarchy.push(childTag('next:route', route));

  const callerTags = fetchOptions.tags;
  const base = createBlazeFetch(cache, {
    ...fetchOptions,
    // Wrapper-level default: the hierarchy, then the caller's own tag callback if one was
    // given (composed, never replaced), or fetch's default pair otherwise — one tag drops
    // the whole wrapper's content, the other a single resource.
    tags: (response, url, init) => [
      ...hierarchy,
      ...(callerTags !== undefined
        ? callerTags(response, url, init)
        : defaultTagPair(init.method, url)),
    ],
  });

  return (input, init) => {
    const request = init?.blazeCache;
    // No per-request tags (or a full bypass): the wrapper's own resolution already
    // includes the hierarchy — leave the call untouched.
    if (request === undefined || request === false || request.tags === undefined) {
      return base(input, init);
    }

    const tags = request.tags;
    const merged: BlazeFetchRequestOptions['tags'] =
      typeof tags === 'function'
        ? (response, url, effective) => [...hierarchy, ...tags(response, url, effective)]
        : [...hierarchy, ...tags];
    return base(input, { ...init, blazeCache: { ...request, tags: merged } });
  };
}

/**
 * `['fetch', '<method> <url>']` — `@blaze-cache/fetch`'s private default pair, mirrored
 * here because the package is frozen at 0.5.0 and does not export it. One tag drops
 * everything this wrapper stored (`cache.invalidateTags('fetch')`), the other a single
 * resource.
 */
function defaultTagPair(method: string, url: string): string[] {
  return ['fetch', `${method.toLowerCase()} ${url}`];
}

// Compile-time proof that the wrapper's tags callback matches the option type it feeds.
type Assert<T extends true> = T;
type TagsSignature = Assert<
  NonNullable<BlazeFetchOptions['tags']> extends (
    response: Response,
    url: string,
    init: BlazeFetchEffectiveInit,
  ) => readonly string[]
    ? true
    : false
>;
