import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot'

import { BlazeShell } from '../components/blaze-shell'
import { getTodos, NOTICE } from '../lib/data'

// Rendered per request: the snapshot must carry *this* request's records, so the page is
// never prerendered at build time with a capture that is already stale on first hit.
export const dynamic = 'force-dynamic'

/**
 * The server half of the bridge — there is no cache here, only plain records.
 *
 * `makeSnapshotFromRecords` comes from `@blaze-cache/integration-core/snapshot`, a
 * subpath whose only runtime core import is `@blaze-cache/core/shared`: nothing in this
 * file (or in the client shell it renders) reaches the wasm-backed root, which is what
 * `scripts/check-server-bundle.mjs` verifies against the built `.next/server` output.
 */
export default function Page() {
  const snapshot = makeSnapshotFromRecords(
    [
      // Tagged at the binding level (`framework`, `next`), not `next:route`: the seed is
      // the shell SSR painted, while `next:route` marks what `withBlazeFetch` fetches —
      // the tag `invalidateTags('next:route')` revalidates, `revalidateTag`-style.
      { key: 'next:todos', value: getTodos(), tags: ['framework', 'next'] },
      { key: 'next:notice', value: NOTICE, tags: ['framework', 'next'] },
    ],
    { capturedAt: Date.now() },
  )

  return <BlazeShell snapshot={snapshot} />
}
