import type { IncomingMessage, ServerResponse } from 'node:http'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * A tiny fake API so the demo can prove what the cache is doing.
 *
 * `/api/profile` costs 400 ms of artificial latency and bumps a counter: the first visit
 * pays it (through `useBlazeAsyncValue`'s loader), every later read comes from the cache
 * and the counter stops moving. `/api/__stats` exposes it to the UI.
 */
function fakeApi() {
  let hits = 0
  const profile = {
    name: 'Ada',
    role: 'kernel engineer',
    fetchedAt: Date.now(),
  }

  return (request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const url = request.url ?? ''
    if (!url.startsWith('/api')) return next()

    const send = (status: number, body: unknown) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(body))
    }

    if (request.method === 'GET' && url.startsWith('/api/__stats')) {
      send(200, { serverHits: hits })
      return
    }

    if (request.method === 'GET' && url.startsWith('/api/profile')) {
      hits += 1
      const serverHits = hits
      setTimeout(() => {
        send(200, { ...profile, fetchedAt: Date.now(), serverHits })
      }, 400)
      return
    }

    send(404, { error: 'not found' })
  }
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'blaze-example-react-mock-api',
      configureServer(server) {
        server.middlewares.use(fakeApi())
      },
      // `vite preview` serves `dist/` without the dev middleware above, so the fake API has
      // to be registered here too — otherwise `/api/*` falls through to index.html and the
      // demo reads HTML as if it were JSON.
      configurePreviewServer(server) {
        server.middlewares.use(fakeApi())
      },
    },
  ],
  optimizeDeps: {
    // The packages ship plain ESM with an explicit `?url` import for the wasm binary; leaving
    // them out of the pre-bundle keeps `import.meta.url` meaningful if you rely on the
    // zero-config default instead.
    exclude: ['@blaze-cache/core', '@blaze-cache/react'],
  },
  server: {
    port: 5181,
  },
})
