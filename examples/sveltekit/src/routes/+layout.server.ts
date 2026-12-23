import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot'

import { NOTICE, NOTICE_KEY, TODOS, TODOS_KEY } from '$lib/data'
import type { LayoutServerLoad } from './$types'

/**
 * The load half of the bridge: this request's records, shaped by the shared safe
 * bridge (`makeSnapshotFromRecords` — server-safe, its only core import is
 * `@blaze-cache/core/shared`), handed to the client through SvelteKit's own `data`.
 *
 * This module never touches wasm or IndexedDB, and there is no module-level cache
 * here: every request builds its own snapshot, which is what keeps concurrent renders
 * from seeing each other's records.
 */
export const load: LayoutServerLoad = async () => {
  return {
    blaze: makeSnapshotFromRecords(
      [
        { key: TODOS_KEY, value: TODOS, tags: ['framework', 'sveltekit'] },
        { key: NOTICE_KEY, value: NOTICE, tags: ['framework'] },
      ],
      { capturedAt: Date.now() },
    ),
  }
}
