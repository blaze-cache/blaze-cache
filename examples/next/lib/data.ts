/**
 * The example's plain data — deliberately free of any `@blaze-cache` import, so the same
 * module is safe in a server component, a route handler and a client component alike.
 * The cache only ever sees it as *records* handed to `makeSnapshotFromRecords`.
 */

/** One todo. */
export interface Todo {
  id: number
  text: string
  done: boolean
}

/** The notice seeded beside the list — the snapshot's second record. */
export const NOTICE = 'These records were rendered on the server and restored on the client.'

/** The list the server renders into the HTML *and* into the snapshot. */
export const TODOS: Todo[] = [
  { id: 1, text: 'Render the shell on the server', done: true },
  { id: 2, text: 'Bridge records with makeSnapshotFromRecords', done: true },
  { id: 3, text: 'Flip useBlazeHydrated after the hydrate settles', done: false },
]

/** A fresh copy per request — a `force-dynamic` render must not share mutable state. */
export function getTodos(): Todo[] {
  return TODOS.map((todo) => ({ ...todo }))
}
