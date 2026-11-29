import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { DevtoolsPanel } from '@blaze-cache/devtools-react'
import { cache } from './blaze.js'

import App from './App.js'
import './style.css'

const container = document.getElementById('root')
if (!container) throw new Error('blaze-example-ofetch: #root is missing')

const devtoolsEnabled =
  import.meta.env.DEV &&
  (import.meta.env.VITE_DEVTOOLS === 'true' || import.meta.env.MODE === 'devtools')

createRoot(container).render(
  <StrictMode>
    <App />
    <DevtoolsPanel cache={cache} enabled={devtoolsEnabled} />
  </StrictMode>,
)
