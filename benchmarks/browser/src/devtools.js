/**
 * Mounts the real devtools panel against the caches the benchmark creates.
 *
 * The runner imports this only for a `--devtools` run, so a detached run never loads
 * React and never installs a hook — the baseline path stays untouched. The panel observes
 * exactly one cache at a time: `stores.mjs`'s hook hands over each blaze cache as the
 * registry creates it, the previous one is detached, and the swap is flushed
 * synchronously so the listener is in place before the harness measures (the warmup
 * batches backstop it anyway).
 */
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { DevtoolsPanel } from '@blaze-cache/devtools-react';

import { setCacheHook } from '../../cache/stores.mjs';

let mounted = false;

/** Idempotent: mounting twice must not double-subscribe the panel to a cache. */
export function mountDevtools() {
  if (mounted) return;
  mounted = true;

  const host = document.createElement('div');
  host.id = 'blaze-bench-devtools';
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (caches) =>
    root.render(createElement(DevtoolsPanel, { caches, enabled: true, defaultOpen: true }));

  render([]);
  setCacheHook((cache) => {
    // One observed cache at a time: swapping keeps the panel's render cost constant and
    // detaches the previous (already disposed) cache instead of accumulating handles.
    // `crossTab` stays unset — the zero-cost single-tab default, as in a plain app.
    flushSync(() => render([cache]));
  });
}
