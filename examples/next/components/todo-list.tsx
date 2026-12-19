'use client'

import { useBlazeHydrated, useBlazeValue } from '@blaze-cache/next'

import type { Todo } from '../lib/data'

/**
 * Reads the two records the server seeded — through the snapshot on the first pass, and
 * through the live cache once the provider has swapped. `useBlazeHydrated()` is `false`
 * on the server *and* on the first client pass, so this subtree hydrates from identical
 * markup; it flips only after the snapshot restore and the IndexedDB hydrate have both
 * settled.
 */
export function TodoList() {
  const todos = useBlazeValue<Todo[]>('next:todos')
  const notice = useBlazeValue<string>('next:notice')
  const hydrated = useBlazeHydrated()
  const list = todos ?? []

  return (
    <section>
      <h2>Seeded by the server snapshot</h2>
      <p id="blaze-notice">{notice ?? '—'}</p>
      <ul id="blaze-todos">
        {list.map((todo) => (
          <li key={todo.id} data-done={todo.done}>
            {todo.text}
          </li>
        ))}
      </ul>
      <p id="blaze-gate">{hydrated ? 'hydrated' : 'hydrating…'}</p>
    </section>
  )
}
