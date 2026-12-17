import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { BlazeProvider } from '@blaze-cache/react'

import App from './App.js'
import { cache } from './blaze.js'
import './style.css'

const container = document.getElementById('root')
if (!container) throw new Error('blaze-example-react: #root is missing')

createRoot(container).render(
  <StrictMode>
    <BlazeProvider
      cache={cache}
      onError={(error, source) => console.error(`[blaze-cache] ${source} failed`, error)}
    >
      <App />
    </BlazeProvider>
  </StrictMode>,
)
