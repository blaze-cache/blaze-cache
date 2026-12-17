import { createCache } from '@blaze-cache/core'
import type { BlazeCache } from '@blaze-cache/core'
import wasmUrl from '@blaze-cache/core/pkg/blaze_cache_wasm_bg.wasm?url'

/** One todo, stored by reference — the row you toggle is the object the cache holds. */
export interface Todo {
  text: string
  done: boolean
}

/** What the fake API hands back for the profile card. */
export interface Profile {
  name: string
  role: string
  fetchedAt: number
  serverHits: number
}

const params = new URLSearchParams(window.location.search)

/** `?persistence=off` makes the cache memory-only; `?tiered=off` hydrates everything. */
export const persistence = params.get('persistence') !== 'off'
/**
 * Tiered mode only exists *inside* persistence — with `?persistence=off` there is no
 * disk tier to be lazy about, so the flag reads off no matter what the URL says.
 */
export const tiered = persistence && params.get('tiered') !== 'off'

/** The tags the imperative helpers purge by — the `<binding>:<feature>` hierarchy. */
export const TAGS = {
  todos: 'react:todos',
  profile: 'react:profile',
  notice: 'react:notice',
} as const

/** The one key `useBlazeValue` watches in the notice panel. */
export const NOTICE_KEY = 'react:demo:notice'

/** The key the Suspense profile card loads — and refetches by deleting. */
export const PROFILE_KEY = 'react:demo:profile'

const DEFAULT_NOTICE = 'Writes here are by reference — no clone, no proxy.'

/**
 * A key whose lexicographic order is **newest first**.
 *
 * `query()` pages in ascending key order, so an inverted timestamp puts the todo you
 * just added at the top of page one instead of hiding it behind `loadMore()`. The
 * sequence suffix keeps two writes in the same millisecond from colliding.
 */
let sequence = 0
export function todoKey(): string {
  sequence += 1
  const inverted = String(Number.MAX_SAFE_INTEGER - Date.now()).padStart(16, '0')
  return `todos:${inverted}-${String(sequence).padStart(4, '0')}`
}

/**
 * One cache for the page: indexed (so `useBlazeQueryState` can run filters) and, by
 * default, tiered — IndexedDB is the source of truth, memory is a bounded working set,
 * and `useBlazeAsyncValue` is what reads values that live only on disk.
 *
 * The wasm binary is passed explicitly with `wasmUrl` (a bundler URL import) so the path
 * survives dependency pre-bundling.
 */
export const cache: BlazeCache = await createCache({
  capacity: 64,
  indexes: true,
  persistence: persistence
    ? {
        namespace: 'blaze-example-react',
        tiered,
        writeMode: 'immediate',
        maxBytes: 64 * 1024,
      }
    : false,
  wasmUrl,
})

/**
 * The loader behind the Suspense profile card: fetch, then store the result by
 * reference so the next read is a cache hit rather than a second request.
 *
 * The key is the hook's — a custom loader takes the same `key` the hook was called
 * with, which is what makes `useBlazeInvalidate().key(PROFILE_KEY)` able to force the
 * next render to fetch again.
 */
export async function loadProfile(key: string): Promise<Profile> {
  // Tiered hydrate is metadata-only, so a reloaded page lands here with the value still
  // on disk: read it back first and only pay the 400 ms fetch when it is genuinely gone.
  const resident = (await cache.getAsync(key)) as Profile | undefined
  if (resident !== undefined) return resident

  const response = await fetch('/api/profile', { cache: 'no-store' })
  if (!response.ok) throw new Error(`profile request failed with ${response.status}`)
  const profile = (await response.json()) as Profile
  cache.set(key, profile, { tags: [TAGS.profile] })
  return profile
}

/**
 * First-run content, written only when it is missing — `queryAsync`/`getAsync` read
 * through to IndexedDB, so a reload keeps the list you already built instead of
 * re-seeding on top of it.
 */
async function seed(): Promise<void> {
  if ((await cache.getAsync(NOTICE_KEY)) === undefined) {
    cache.set(NOTICE_KEY, DEFAULT_NOTICE, { tags: [TAGS.notice] })
  }
  const existing = await cache.queryAsync({ prefix: 'todos:', limit: 1 })
  if (existing.items.length > 0) return
  const starters = [
    'Wire the provider up',
    'Read a value reactively',
    'Page a query',
    'Toggle a row',
    'Watch the listener count',
    'Purge a kind',
    'Flush to IndexedDB',
    'Reload and read from disk',
  ]
  for (const text of starters) cache.set(todoKey(), { text, done: false }, { tags: [TAGS.todos] })
}

await seed()
