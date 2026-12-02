/**
 * The optional in-app panel.
 *
 * It is a thin rendering of `useDevtools()`: all cache access goes through the same hook a
 * headless consumer uses, and every mutation goes through the action layer so 0.4.0's
 * multi-tab sync sees an ordinary local write. Nothing here reads a live cache value for
 * display — the inspector reads a redaction-aware summary; only "Edit" reads the raw value
 * behind an explicit user click.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DevtoolsCacheLike, ValueSummary } from '@blaze-cache/devtools';

import { Entries, Feed, Overview, PersistencePanel, SetForm } from './components.js';
import type { RunAction, SetDraft, SetFields } from './components.js';
import { withConfirmation } from './confirm.js';
import { isDevtoolsEnabled, matchesShortcut } from './enabled.js';
import { DEVTOOLS_CSS } from './styles.js';
import type { CrossTabStoreOptions } from './store.js';
import { useDevtools } from './useDevtools.js';

type Tab = 'overview' | 'entries' | 'events' | 'persistence';
const TABS: readonly Tab[] = ['overview', 'entries', 'events', 'persistence'];

export interface DevtoolsPanelProps {
  /** Convenience prop for a single instance. Ignored when `caches` is supplied. */
  cache?: DevtoolsCacheLike;
  /** Several caches in one selector. Diffed by object identity. */
  caches?: DevtoolsCacheLike[];
  /** Defaults to the automatic production gate; `true` opts in even in a PROD build. */
  enabled?: boolean;
  /** Start expanded instead of showing only the toggle button. */
  defaultOpen?: boolean;
  label?: string;
  maxEntries?: number;
  maxEvents?: number;
  position?: 'bottom-right' | 'bottom-left';
  /** Declarative shortcut, e.g. `'mod+shift+k'` (Meta on macOS, Control elsewhere). */
  shortcut?: string;
  /**
   * Cross-tab aggregation: one `blaze-cache:devtools:${namespace}` channel while the
   * panel is open. Omit to keep the panel single-tab (the zero-cost default).
   */
  crossTab?: CrossTabStoreOptions;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function DevtoolsPanel({
  cache,
  caches,
  enabled: explicitEnabled,
  defaultOpen = false,
  label,
  maxEntries,
  maxEvents,
  position = 'bottom-right',
  shortcut = 'mod+shift+k',
  crossTab,
}: DevtoolsPanelProps) {
  const enabled = isDevtoolsEnabled(explicitEnabled);
  const observed = useMemo(() => caches ?? (cache === undefined ? [] : [cache]), [cache, caches]);
  // Declared before the hook below: the cross-tab channel exists exactly while open.
  const [open, setOpen] = useState(defaultOpen);
  const dev = useDevtools({
    ...(observed.length > 0 ? { caches: observed } : {}),
    enabled,
    label,
    maxEntries,
    maxEvents,
    // Opening says hello, closing says bye — the plan's "when the panel opens" semantics.
    crossTab: open ? crossTab : undefined,
  });

  const [tab, setTab] = useState<Tab>('overview');
  const [filter, setFilter] = useState('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [inspector, setInspector] = useState<ValueSummary | null>(null);
  const [draft, setDraft] = useState<SetDraft | undefined>(undefined);
  const [draftVersion, setDraftVersion] = useState(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // One dispatcher for every mutation: confirmation first, errors collected into the
  // panel instead of thrown into the host app's click handler.
  const run = useCallback<RunAction>((actionLabel, action, confirmation) => {
    try {
      const result = withConfirmation(confirmation, action);
      if (result instanceof Promise) {
        void result.catch((error: unknown) => setLocalError(`${actionLabel}: ${describe(error)}`));
      }
    } catch (error) {
      setLocalError(`${actionLabel}: ${describe(error)}`);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      if (matchesShortcut(event, shortcut)) {
        event.preventDefault();
        setOpen((current) => !current);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, shortcut]);

  useEffect(() => {
    if (!open) return;
    // Only an open panel ticks — a closed devtools instance has no timers at all.
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (selectedKey === null || dev.actions === null) {
      setInspector(null);
      return;
    }
    try {
      setInspector(dev.actions.summary(selectedKey));
    } catch (error) {
      setLocalError(`inspect: ${describe(error)}`);
    }
  }, [selectedKey, dev.actions, dev.rows, dev.snapshot]);

  if (!enabled) return null;

  const edit = (key: string): void => {
    try {
      const raw = dev.actions?.get(key);
      let text = '';
      if (raw !== undefined) text = JSON.stringify(raw, null, 2) ?? String(raw);
      // Prefilled text is JSON.stringify output, which `auto` parses just as well. Forcing
      // `json` here meant a plain-text replacement of that value failed on submit.
      setDraft({ key, value: text, parse: 'auto' });
      setDraftVersion((version) => version + 1);
      setTab('entries');
    } catch (error) {
      setLocalError(`edit: ${describe(error)}`);
    }
  };

  const submitSet = (fields: SetFields): void => {
    run('set', () =>
      dev.commit(() => {
        dev.actions?.set(fields.key, fields.value, {
          parse: fields.parse,
          ...(fields.ttlMs === undefined ? {} : { ttlMs: fields.ttlMs }),
          ...(fields.tags.length === 0 ? {} : { tags: fields.tags }),
        });
        setDraft(undefined);
        setDraftVersion((version) => version + 1);
      }),
    );
  };

  return (
    <div className={`blaze-devtools blaze-devtools--${position}`}>
      <style data-blaze-devtools>{DEVTOOLS_CSS}</style>
      <button
        type="button"
        className="blaze-devtools__toggle"
        aria-expanded={open}
        aria-label="Toggle Blaze Cache devtools"
        onClick={() => setOpen((current) => !current)}
      >
        {open ? '✕ blaze cache' : 'blaze cache devtools'}
      </button>

      {open && (
        <section className="blaze-devtools__panel" role="region" aria-label="Blaze Cache devtools">
          <header className="blaze-devtools__header">
            <span className="blaze-devtools__title">Blaze Cache</span>
            {dev.caches.length > 1 && (
              <select
                aria-label="cache"
                value={dev.selected?.cacheId ?? ''}
                onChange={(event) => dev.select(event.target.value)}
              >
                {dev.caches.map((info) => (
                  <option key={info.cacheId} value={info.cacheId}>
                    {info.label ?? info.cacheId}
                  </option>
                ))}
              </select>
            )}
            {dev.caches.length === 1 && (
              <span className="blaze-devtools__muted">
                {dev.selected?.label ?? dev.selected?.cacheId ?? 'no cache attached'}
              </span>
            )}
            <span className="blaze-devtools__spacer" />
            <span className="blaze-devtools__muted">{shortcut}</span>
          </header>

          <div className="blaze-devtools__tabs" role="tablist" aria-label="devtools sections">
            {TABS.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={tab === name}
                onClick={() => setTab(name)}
              >
                {name}
              </button>
            ))}
          </div>

          <div className="blaze-devtools__body" role="tabpanel">
            {(dev.error !== null || localError !== null) && (
              <p className="blaze-devtools__error" role="alert">
                {dev.error ?? localError}
              </p>
            )}

            {tab === 'overview' && (
              <Overview
                snapshot={dev.snapshot}
                actions={dev.actions}
                run={run}
                commit={dev.commit}
                onRefresh={dev.refresh}
                caches={dev.caches}
                tabs={dev.tabs}
                hiddenTabs={dev.hiddenTabs}
                targetTab={dev.targetTab}
                crossTabEnabled={crossTab !== undefined}
                onSelectTab={(tabId) => {
                  // A local selection belongs to this tab's rows; a remote view starts clean.
                  setSelectedKey(null);
                  setInspector(null);
                  dev.selectTab(tabId);
                }}
              />
            )}
            {tab === 'entries' && (
              <Entries
                rows={dev.rows}
                now={now}
                inspector={inspector}
                selectedKey={selectedKey}
                nextCursor={dev.nextCursor}
                loading={dev.loading}
                onSelect={(key) => setSelectedKey(key)}
                onLoadMore={dev.loadMore}
                onTouch={(key) =>
                  run('touch', () =>
                    dev.commit(() => {
                      dev.actions?.touch(key);
                    }),
                  )
                }
                onDelete={(key) =>
                  run('delete', () =>
                    dev.commit(() => {
                      dev.actions?.delete(key);
                      if (selectedKey === key) setSelectedKey(null);
                    }),
                  )
                }
                onEdit={edit}
              >
                <SetForm key={draftVersion} draft={draft} onSubmit={submitSet} />
              </Entries>
            )}
            {tab === 'events' && (
              <Feed
                events={dev.events}
                filter={filter}
                onFilter={setFilter}
                maxEvents={maxEvents}
              />
            )}
            {tab === 'persistence' && (
              <PersistencePanel
                stats={dev.snapshot?.payload.persistence ?? null}
                actions={dev.actions}
                run={run}
                commit={dev.commit}
                onRotate={(generation) =>
                  run(
                    'rotate',
                    () => dev.commit(() => dev.actions?.rotate(generation)),
                    `Rotate persistence generation to "${generation}"? Queued writes from the old session will be dropped.`,
                  )
                }
              />
            )}
          </div>
        </section>
      )}
    </div>
  );
}
