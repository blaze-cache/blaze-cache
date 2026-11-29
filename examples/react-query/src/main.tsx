import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { QueryClientProvider } from '@tanstack/react-query'
import { DevtoolsPanel } from '@blaze-cache/devtools-react'

import App from './App.js'
import { cache, queryClient } from './blaze.js'
import './style.css'

const container = document.getElementById('root')
if (!container) throw new Error('blaze-example-react-query: #root is missing')

const devtoolsEnabled =
  import.meta.env.DEV &&
  (import.meta.env.VITE_DEVTOOLS === 'true' || import.meta.env.MODE === 'devtools')

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
    <DevtoolsPanel cache={cache} enabled={devtoolsEnabled} />
  </StrictMode>,
)
