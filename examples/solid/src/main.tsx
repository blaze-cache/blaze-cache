import { render } from 'solid-js/web'

import { BlazeProvider } from '@blaze-cache/solid'

import App from './App.js'
import { cache } from './blaze.js'
import './style.css'

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('blaze-example-solid: #root is missing')

render(
  () => (
    <BlazeProvider
      cache={cache}
      onError={(error, source) => console.error(`[blaze-cache] ${source} failed`, error)}
    >
      <App />
    </BlazeProvider>
  ),
  rootEl,
)
