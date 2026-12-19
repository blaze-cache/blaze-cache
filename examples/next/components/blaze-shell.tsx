'use client'

import { readRestored } from '@blaze-cache/integration-core/snapshot'
import { BlazeCacheProvider, useBlazeCache, useBlazeHydrated } from '@blaze-cache/next'
import dynamic from 'next/dynamic'
import { useEffect } from 'react'

import { TodoList } from './todo-list'

/**
 * The fetch demo reaches `@blaze-cache/fetch`, which reaches `@blaze-cache/core`'s
 * wasm-backed root for key hashing. Loading it with `ssr: false` keeps that import out
 * of the server bundle — the build-time check in `scripts/check-server-bundle.mjs`
 * fails the build if it ever lands there.
 */
const FetchDemo = dynamic(() => import('./fetch-demo').then((module) => module.FetchDemo), {
  ssr: false,
  loading: () => null,
})

/**
 * The client shell: one `BlazeCacheProvider` seeded with the server's snapshot.
 *
 * The cache itself is created in an effect (client only) — the provider never touches
 * wasm or IndexedDB during the server render, and `initialSnapshot` gives the first
 * client pass exactly the values the server painted, so hydration starts from parity.
 */
export function BlazeShell({ snapshot }: { snapshot: unknown }) {
  return (
    <BlazeCacheProvider
      initialSnapshot={snapshot}
      createCache={{
        capacity: 64,
        persistence: { namespace: 'blaze-example-next', writeMode: 'immediate' },
      }}
    >
      <Frame />
    </BlazeCacheProvider>
  )
}

function Frame() {
  const hydrated = useBlazeHydrated()
  const { cache } = useBlazeCache()

  // A debug surface for the parity test: the snapshot records staged beside the live
  // cache. `readRestored` reads that overlay on purpose — restores are not writes, so
  // `cache.peek` never sees them.
  useEffect(() => {
    const target = window as typeof window & {
      __blaze?: { seeded: (key: string) => unknown }
    }
    target.__blaze = { seeded: (key: string) => readRestored(cache, key) }
    return () => {
      delete target.__blaze
    }
  }, [cache])

  return (
    <div id="blaze-shell" data-hydrated={hydrated}>
      <TodoList />
      <FetchDemo />
    </div>
  )
}
