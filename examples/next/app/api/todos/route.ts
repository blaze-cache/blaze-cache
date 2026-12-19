import { getTodos } from '../../../lib/data'

/**
 * The example's API: plain JSON, no cache on this side either. The client reaches it
 * through `withBlazeFetch`, which stores the response under the `next:route` hierarchy.
 */
export function GET(): Response {
  return Response.json(getTodos())
}
