/**
 * The cross-framework harness (0.6.0 Stage 6 browser gate: "cross-framework records
 * sharing one cache").
 *
 * React and Vue mount over **one** `@blaze-cache/core` instance — not two caches that
 * happen to live on one page. The spec drives writes through each framework's own
 * binding and asserts:
 *
 *   - a write from React reaches Vue's subscription live (and vice versa) — no reload,
 *     no polling, one multiplexer doing the dispatch;
 *   - both frames' owned records coexist in the same store without clobbering;
 *   - unmounting both trees leaves `multiplexerStats(cache)` at zero views and detached
 *     — the zero-listeners teardown contract, in a browser, across two frameworks.
 *
 * `window.__harness` is the test seam: the shared cache, the stats reader, and the two
 * unmount functions. Plain `createElement` / `h()` on purpose — no JSX transform, no SFC
 * compiler, one less moving part in a harness whose only job is to exercise the bindings.
 */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createApp, defineComponent, h as vueH } from 'vue';

import wasmUrl from '@blaze-cache/core/pkg/blaze_cache_wasm_bg.wasm?url';
import { createCache } from '@blaze-cache/core';
import { multiplexerStats } from '@blaze-cache/integration-core';
import { BlazeProvider, useBlazeCache, useBlazeValue } from '@blaze-cache/react';
import { createBlazePlugin, useBlaze, useBlazeValue as useVueBlazeValue } from '@blaze-cache/vue';

/** The key both frameworks read: the live cross-update channel. */
const SHARED_KEY = 'shared:note';
/** Each framework's own record: proves coexistence without a forced collision. */
const REACT_OWNED = 'shared:react-owned';
const VUE_OWNED = 'shared:vue-owned';

const cache = await createCache({ wasmUrl });

// ------------------------------------------------------------------- React side

function ReactPanel() {
  const live = useBlazeValue(SHARED_KEY);
  const owned = useBlazeValue(REACT_OWNED);
  // The context value: `{ cache, onError }` — the cache itself lives on `.cache`.
  const { cache: store } = useBlazeCache();

  const write = () => {
    store.set(SHARED_KEY, 'hello from react');
    store.set(REACT_OWNED, 'written by react');
  };

  return createElement(
    'section',
    { 'data-testid': 'react' },
    createElement('h2', null, 'React'),
    createElement(
      'p',
      null,
      'react sees: ',
      createElement('span', { 'data-testid': 'react-note' }, live ?? '—'),
    ),
    createElement(
      'button',
      { 'data-testid': 'react-write', type: 'button', onClick: write },
      'write from react',
    ),
    createElement(
      'p',
      null,
      'react-owned: ',
      createElement('span', { 'data-testid': 'react-owned' }, owned ?? '—'),
    ),
  );
}

const reactRoot = createRoot(document.getElementById('react-root'));
reactRoot.render(
  createElement(
    BlazeProvider,
    {
      cache,
      onError: (error, source) => console.error(`[blaze-cache] react ${source} failed`, error),
    },
    createElement(ReactPanel),
  ),
);

// ---------------------------------------------------------------------- Vue side

const VuePanel = defineComponent({
  name: 'VuePanel',
  setup() {
    const live = useVueBlazeValue(SHARED_KEY);
    const owned = useVueBlazeValue(VUE_OWNED);
    const store = useBlaze();

    const write = () => {
      store.set(SHARED_KEY, 'hello from vue');
      store.set(VUE_OWNED, 'written by vue');
    };

    return () =>
      vueH('section', { 'data-testid': 'vue' }, [
        vueH('h2', null, 'Vue'),
        vueH('p', null, [
          'vue sees: ',
          vueH('span', { 'data-testid': 'vue-note' }, live.value ?? '—'),
        ]),
        vueH(
          'button',
          { 'data-testid': 'vue-write', type: 'button', onClick: write },
          'write from vue',
        ),
        vueH('p', null, [
          'vue-owned: ',
          vueH('span', { 'data-testid': 'vue-owned' }, owned.value ?? '—'),
        ]),
      ]);
  },
});

const vueApp = createApp(VuePanel);
vueApp.use(createBlazePlugin(cache));
vueApp.mount('#vue-root');

// ------------------------------------------------------------------ test seam

window.__harness = {
  cache,
  /** What the shared multiplexer currently holds for the one cache. */
  stats: () => multiplexerStats(cache),
  /** Raw read — the coexisting-records assertion reads both owned keys through it. */
  get: (key) => cache.get(key),
  unmountReact: () => reactRoot.unmount(),
  unmountVue: () => vueApp.unmount(),
};
