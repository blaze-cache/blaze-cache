/** One seeded todo — the shape both sides of the boundary render. */
export interface Todo {
  id: number
  text: string
  done: boolean
}

/** The cache key the list lives under — the same key on both sides of the boundary. */
export const TODOS_KEY = 'sveltekit:todos'

/** The second bridged record: a plain string, to prove values aren't only objects. */
export const NOTICE_KEY = 'sveltekit:notice'

export const NOTICE = 'hello from the server'

/** What the server seeds and the client must paint byte-identically on its first pass. */
export const TODOS: Todo[] = [
  { id: 1, text: 'Render the shell on the server', done: true },
  { id: 2, text: 'Bridge records with makeSnapshotFromRecords', done: true },
  { id: 3, text: 'Install the context in +layout.svelte', done: false },
]
