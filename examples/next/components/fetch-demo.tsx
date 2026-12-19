'use client'

import { useBlazeCache, useBlazeInvalidate } from '@blaze-cache/next'
import { withBlazeFetch } from '@blaze-cache/next/fetch'
import { useMemo, useState } from 'react'

/**
 * `withBlazeFetch` over the example's route handler.
 *
 * Every stored response carries the full tag path — `framework → next → next:route →
 * next:route:todos → fetch → get /api/todos` — so `invalidateTags('next:route')` drops
 * exactly what this wrapper fetched and the next load goes back to the network: the
 * client-side `revalidateTag` shape. The wrapper is rebuilt whenever the provider swaps
 * the snapshot window for the real cache, because it reads the cache from context.
 */
export function FetchDemo() {
  const { cache } = useBlazeCache()
  const invalidate = useBlazeInvalidate()
  const request = useMemo(
    () =>
      withBlazeFetch(cache, {
        route: 'todos',
        // Next patches global fetch, and every App Router response comes back with a
        // `Vary` naming its router headers. The wrapper only stores a variant whose
        // `Vary` it can key on (a wrong key would replay another variant's response),
        // so those headers are folded into the key here. Within one page they are
        // constant, so the key stays stable and the second load still hits.
        varyHeaders: [
          'rsc',
          'next-router-state-tree',
          'next-router-prefetch',
          'next-router-segment-prefetch',
        ],
      }),
    [cache],
  )
  const [marker, setMarker] = useState<string | null>(null)
  const [count, setCount] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)

  async function load(): Promise<void> {
    setBusy(true)
    try {
      const response = await request('/api/todos')
      const todos = (await response.json()) as unknown[]
      setMarker(response.headers.get('x-blaze-cache') ?? 'none')
      setCount(todos.length)
    } catch (error) {
      setMarker(`error: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <h2>withBlazeFetch(&apos;/api/todos&apos;)</h2>
      <button id="blaze-load" onClick={load} disabled={busy} type="button">
        Load
      </button>
      <button id="blaze-invalidate" onClick={() => invalidate.tags('next:route')} type="button">
        {'invalidateTags("next:route")'}
      </button>
      <p id="blaze-marker">{marker ?? 'no request yet'}</p>
      <p id="blaze-count">{count === null ? '—' : `${count} todos`}</p>
    </section>
  )
}
