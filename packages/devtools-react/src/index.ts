/**
 * `@blaze-cache/devtools-react` — a React panel and a headless hook for Blaze Cache.
 *
 * The panel is optional: `useDevtools()` exposes the same state and actions for an app's
 * own UI. Both are inert in a production build unless `enabled: true` is passed explicitly,
 * and neither registers a listener until a cache is attached.
 *
 * @packageDocumentation
 */
export { DevtoolsPanel } from './Panel.js';
export type { DevtoolsPanelProps } from './Panel.js';

export { useDevtools } from './useDevtools.js';
export type { UseDevtoolsOptions, UseDevtoolsResult } from './useDevtools.js';

export { DevtoolsStore } from './store.js';
export type {
  CrossTabStoreOptions,
  DevtoolsCacheInfo,
  DevtoolsStoreOptions,
  DevtoolsStoreState,
} from './store.js';

export { isDevtoolsEnabled, matchesShortcut } from './enabled.js';
export { withConfirmation } from './confirm.js';
export type { ConfirmFunction } from './confirm.js';
export { DEVTOOLS_CSS } from './styles.js';

// Presentational components are public so an app can build a custom panel out of the
// same pieces the built-in one uses.
export { Entries, Feed, Overview, PersistencePanel, SetForm } from './components.js';
export type { RunAction, SetDraft, SetFields } from './components.js';
