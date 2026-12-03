/**
 * Presentational pieces of the panel.
 *
 * Everything here takes props and renders markup — no cache access, no effects, no store.
 * That keeps the interaction logic in `Panel`/`DevtoolsStore` and lets `renderToString`
 * cover the whole visual surface without a DOM shim.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, UIEvent } from 'react';
import type { CacheStats, PersistenceStats } from '@blaze-cache/core';
import type {
  DevtoolsActions,
  DevtoolsEvent,
  DevtoolsScanRow,
  DevtoolsSnapshot,
  RemoteTab,
  ValueSummary,
} from '@blaze-cache/devtools';

import type { DevtoolsCacheInfo } from './store.js';
import { FALLBACK_ROW_PX, FALLBACK_VIEWPORT_PX, computeRowWindow } from './virtual.js';

/** The shared action dispatcher: a label for the UI, the mutation, and an optional confirmation. */
export type RunAction = (
  label: string,
  action: () => void | Promise<void> | undefined,
  confirmation?: string,
) => void;

function Card({ label, value }: { label: string; value: string | number }): ReactNode {
  return (
    <div className="blaze-devtools__card">
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

function pct(rate: number | undefined): string {
  return rate === undefined ? '0%' : `${Math.round(rate * 100)}%`;
}

/**
 * `JSON.stringify` throws on BigInt and cyclic structures. The inspector can be showing
 * a hostile peer's `tab-state` row, so an unserializable value must degrade to a marker
 * instead of unmounting the whole React root mid-render.
 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return '[unserializable value]';
  }
}

export function Overview({
  snapshot,
  actions,
  run,
  commit,
  onRefresh,
  caches = [],
  tabs = [],
  hiddenTabs = 0,
  targetTab = null,
  onSelectTab,
  crossTabEnabled = false,
}: {
  snapshot: DevtoolsSnapshot | null;
  actions: DevtoolsActions | null;
  run: RunAction;
  commit: (action: () => void | Promise<void> | undefined) => void;
  onRefresh: () => void;
  /** Cross-tab aggregation props: absent = the single-tab panel (section hidden). */
  caches?: readonly DevtoolsCacheInfo[];
  tabs?: readonly RemoteTab[];
  hiddenTabs?: number;
  targetTab?: string | null;
  onSelectTab?: (tabId: string | null) => void;
  crossTabEnabled?: boolean;
}): ReactNode {
  const stats: CacheStats | undefined = snapshot?.payload.stats;
  const persistence: PersistenceStats | null = snapshot?.payload.persistence ?? null;
  const label = (ref: { cacheId: string; label?: string }): string => ref.label ?? ref.cacheId;
  return (
    <div>
      {crossTabEnabled && (
        <div className="blaze-devtools__section">
          <h3>Tabs</h3>
          <ul className="blaze-devtools__tablist" aria-label="open tabs">
            <li>
              <button
                type="button"
                aria-pressed={targetTab === null}
                onClick={() => onSelectTab?.(null)}
              >
                This tab{targetTab === null ? ' · viewing' : ''}
              </button>
              <span className="blaze-devtools__muted">
                {caches.length === 0 ? 'no caches' : caches.map(label).join(', ')}
              </span>
            </li>
            {tabs.map((tab) => (
              <li key={tab.tabId}>
                <button
                  type="button"
                  aria-pressed={targetTab === tab.tabId}
                  onClick={() => onSelectTab?.(tab.tabId === targetTab ? null : tab.tabId)}
                >
                  {tab.tabId.slice(0, 12)}
                  {targetTab === tab.tabId ? ' · viewing' : ''}
                </button>
                <span className="blaze-devtools__muted">
                  {tab.caches.map(label).join(', ') || 'no caches'}
                  {tab.snapshot === null
                    ? ' · no state yet'
                    : ` · ${tab.snapshot.payload.size}/${tab.snapshot.payload.capacity} entries · heard ${new Date(tab.seenAt).toLocaleTimeString()}`}
                </span>
              </li>
            ))}
            {hiddenTabs > 0 && (
              <li className="blaze-devtools__muted">
                {hiddenTabs} more {hiddenTabs === 1 ? 'tab' : 'tabs'} not shown (maxTabs cap)
              </li>
            )}
          </ul>
          {targetTab !== null && (
            <p className="blaze-devtools__muted">
              Viewing {targetTab.slice(0, 12)} — mutations apply to that tab.{' '}
              <button type="button" onClick={() => onSelectTab?.(null)}>
                Back to this tab
              </button>
            </p>
          )}
        </div>
      )}
      <div className="blaze-devtools__cards">
        <Card label="hits" value={stats?.hits ?? 0} />
        <Card label="misses" value={stats?.misses ?? 0} />
        <Card label="hit rate" value={pct(stats?.hitRate)} />
        <Card label="size / capacity" value={`${stats?.size ?? 0} / ${stats?.capacity ?? 0}`} />
        <Card label="evictions" value={stats?.evictions ?? 0} />
        <Card label="expirations" value={stats?.expirations ?? 0} />
        <Card label="pending flushes" value={persistence?.pending ?? 0} />
        <Card label="storage errors" value={persistence?.errors ?? 0} />
      </div>

      <div className="blaze-devtools__section">
        <h3>Actions</h3>
        <div className="blaze-devtools__row">
          <button type="button" onClick={onRefresh}>
            Refresh
          </button>
          <button
            type="button"
            onClick={() =>
              run(
                'prune',
                () =>
                  commit(() => {
                    actions?.prune();
                  }),
                'Prune all expired entries?',
              )
            }
          >
            Prune
          </button>
          <button
            type="button"
            onClick={() =>
              run(
                'clear',
                () =>
                  commit(() => {
                    actions?.clear();
                  }),
                'Clear every entry in this cache?',
              )
            }
          >
            Clear
          </button>
          <button
            type="button"
            onClick={() =>
              run('reset stats', () =>
                commit(() => {
                  actions?.resetStats();
                }),
              )
            }
          >
            Reset stats
          </button>
        </div>
      </div>

      <form
        className="blaze-devtools__section"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const tags = String(data.get('tags') ?? '')
            .split(',')
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0);
          if (tags.length > 0) {
            run('invalidate tags', () =>
              commit(() => {
                actions?.invalidateTags(...tags);
              }),
            );
          }
        }}
      >
        <h3>Invalidate by tag</h3>
        <div className="blaze-devtools__row">
          <label>
            tags (comma separated)
            <input name="tags" placeholder="user, stale" />
          </label>
          <button type="submit">Invalidate</button>
        </div>
      </form>
    </div>
  );
}

/** The default render cap — the same 200 the feed has always shown when no option is given. */
const DEFAULT_FEED_EVENTS = 200;

/**
 * A filterable, oldest-first view of the handle's ring buffer. `maxEvents` is the same
 * option that bounds the ring buffer itself, so one number decides both how many events
 * are kept and how many are rendered.
 */
export function Feed({
  events,
  filter,
  onFilter,
  maxEvents = DEFAULT_FEED_EVENTS,
}: {
  events: readonly DevtoolsEvent[];
  filter: string;
  onFilter: (filter: string) => void;
  maxEvents?: number;
}): ReactNode {
  const types = [...new Set(events.map((event) => event.type))].sort();
  const shown = filter === 'all' ? events : events.filter((event) => event.type === filter);
  return (
    <div>
      <div className="blaze-devtools__row">
        <label>
          event type
          <select value={filter} onChange={(event) => onFilter(event.target.value)}>
            <option value="all">all ({events.length})</option>
            {types.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
      </div>
      {shown.length === 0 ? (
        <p className="blaze-devtools__empty">No events recorded yet.</p>
      ) : (
        <ol className="blaze-devtools__feed" aria-label="cache events">
          {shown.slice(-maxEvents).map((event, index) => (
            <li key={`${event.ts}-${event.type}-${index}`}>
              <time dateTime={new Date(event.ts).toISOString()}>
                {new Date(event.ts).toLocaleTimeString()}
              </time>
              <span className="blaze-devtools__badge">{event.type}</span>
              <span>{event.key ?? '—'}</span>
              <span className="blaze-devtools__muted">
                {event.tabId.slice(0, 6)} · {event.clientId.slice(0, 6)}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function ttlLabel(row: DevtoolsScanRow, now: number): string {
  if (row.expiresAt === null && row.ttlMs === null) return '∞';
  const left = row.expiresAt === null ? (row.ttlMs ?? 0) : row.expiresAt - now;
  if (!Number.isFinite(left) || left <= 0) return 'expired';
  if (left < 1_000) return `${Math.ceil(left)}ms`;
  if (left < 60_000) return `${Math.ceil(left / 1_000)}s`;
  return `${Math.ceil(left / 60_000)}m`;
}

/**
 * The entry table reads one metadata page at a time. Rows whose key was redacted get no
 * per-key actions — a redacted label is not a usable cache key.
 */
export function Entries({
  rows,
  now,
  inspector,
  selectedKey,
  nextCursor,
  loading,
  onSelect,
  onLoadMore,
  onTouch,
  onDelete,
  onEdit,
  children,
}: {
  rows: readonly DevtoolsScanRow[];
  now: number;
  inspector: ValueSummary | null;
  selectedKey: string | null;
  nextCursor: string | null;
  loading: boolean;
  onSelect: (key: string) => void;
  onLoadMore: () => void;
  onTouch: (key: string) => void;
  onDelete: (key: string) => void;
  onEdit: (key: string) => void;
  children?: ReactNode;
}): ReactNode {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [rowHeight, setRowHeight] = useState(FALLBACK_ROW_PX);
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_PX);

  // Measure the first real row and the wrap after commit. Rows are single-line (the
  // stylesheet forces `nowrap`), so one row stands in for all of them; SSR and jsdom
  // report 0 and keep the fallbacks, which is exactly what the tests assert against.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (wrap === null) return;
    const first = wrap.querySelector('tbody tr:not([aria-hidden="true"])');
    const height = first === null ? 0 : first.getBoundingClientRect().height;
    if (height > 0 && height !== rowHeight) setRowHeight(height);
    const viewport = wrap.clientHeight;
    if (viewport > 0 && viewport !== viewportHeight) setViewportHeight(viewport);
  }, [rows, rowHeight, viewportHeight]);

  // Windowed rendering: `loadMore()` can append page after page, and a thousand loaded
  // rows must not become a thousand `<tr>`s. Small tables skip the window entirely.
  const visible = computeRowWindow({
    rowCount: rows.length,
    scrollTop,
    rowHeight,
    viewportHeight,
  });
  const windowed = rows.slice(visible.start, visible.end);
  const onScroll = (event: UIEvent<HTMLDivElement>): void => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  return (
    <div>
      {children}
      {rows.length === 0 ? (
        <p className="blaze-devtools__empty">No entries on this page.</p>
      ) : (
        <div className="blaze-devtools__table-wrap" ref={wrapRef} onScroll={onScroll}>
          <table aria-label="cache entries">
            <thead>
              <tr>
                <th>key</th>
                <th>size</th>
                <th>ttl</th>
                <th>tags</th>
                <th>actions</th>
              </tr>
            </thead>
            <tbody>
              {visible.topPad > 0 && (
                <tr aria-hidden="true" style={{ height: visible.topPad }}>
                  <td colSpan={5} />
                </tr>
              )}
              {windowed.map((row) => {
                const redacted = row.key === '[redacted]';
                return (
                  <tr key={row.key} aria-selected={row.key === selectedKey}>
                    <td>
                      <button type="button" onClick={() => onSelect(row.key)}>
                        {row.key}
                      </button>
                    </td>
                    <td>{row.size ?? 0}</td>
                    <td>{ttlLabel(row, now)}</td>
                    <td>
                      {row.tags.map((tag) => (
                        <span className="blaze-devtools__tag" key={tag}>
                          {tag}
                        </span>
                      ))}
                    </td>
                    <td>
                      {redacted ? (
                        <span className="blaze-devtools__muted">redacted</span>
                      ) : (
                        <>
                          <button type="button" onClick={() => onTouch(row.key)}>
                            touch
                          </button>{' '}
                          <button type="button" onClick={() => onEdit(row.key)}>
                            edit
                          </button>{' '}
                          <button
                            type="button"
                            data-danger="true"
                            onClick={() => onDelete(row.key)}
                          >
                            delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
              {visible.bottomPad > 0 && (
                <tr aria-hidden="true" style={{ height: visible.bottomPad }}>
                  <td colSpan={5} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {nextCursor !== null && (
        <div className="blaze-devtools__section">
          <button type="button" onClick={onLoadMore} disabled={loading}>
            {loading ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
      <div className="blaze-devtools__inspector" aria-label="value inspector">
        <strong>value inspector</strong>
        <pre>{safeJson(inspector ?? { kind: 'none' })}</pre>
      </div>
    </div>
  );
}

export interface SetDraft {
  key?: string;
  value?: string;
  ttlMs?: string;
  tags?: string;
  parse?: 'auto' | 'json' | 'text';
}

export interface SetFields {
  key: string;
  value: string;
  ttlMs: number | undefined;
  tags: string[];
  parse: 'auto' | 'json' | 'text';
}

/** The only place a raw value is read: submitting is an explicit user action. */
export function SetForm({
  draft,
  onSubmit,
}: {
  draft?: SetDraft;
  onSubmit: (fields: SetFields) => void;
}): ReactNode {
  // Controlled: the selector the user sees is the mode that gets submitted. Reading it
  // back from FormData made a re-render or a prefilled "Edit" draft able to disagree with
  // the visible choice — a plain-text edit then failed as invalid JSON.
  const [parse, setParse] = useState<SetFields['parse']>(draft?.parse ?? 'auto');
  return (
    <form
      className="blaze-devtools__section"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const key = String(data.get('key') ?? '').trim();
        if (key.length === 0) return;
        const ttl = String(data.get('ttl') ?? '').trim();
        const parsedTtl = ttl === '' ? undefined : Number(ttl);
        onSubmit({
          key,
          value: String(data.get('value') ?? ''),
          ttlMs: parsedTtl !== undefined && Number.isFinite(parsedTtl) ? parsedTtl : undefined,
          tags: String(data.get('tags') ?? '')
            .split(',')
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0),
          parse,
        });
      }}
    >
      <h3>Set entry</h3>
      <div className="blaze-devtools__row">
        <label>
          key
          <input name="key" defaultValue={draft?.key ?? ''} />
        </label>
        <label>
          ttl (ms)
          <input name="ttl" defaultValue={draft?.ttlMs ?? ''} placeholder="never" />
        </label>
        <label>
          tags
          <input name="tags" defaultValue={draft?.tags ?? ''} placeholder="user, api" />
        </label>
        <label>
          parse
          <select
            name="parse"
            value={parse}
            onChange={(event) => setParse(event.target.value as SetFields['parse'])}
          >
            <option value="auto">auto</option>
            <option value="json">json</option>
            <option value="text">text</option>
          </select>
        </label>
      </div>
      <div className="blaze-devtools__section">
        <label>
          value
          <textarea name="value" defaultValue={draft?.value ?? ''} />
        </label>
      </div>
      <div className="blaze-devtools__section">
        <button type="submit">Set</button>
      </div>
    </form>
  );
}

export function PersistencePanel({
  stats,
  actions,
  run,
  commit,
  onRotate,
}: {
  stats: PersistenceStats | null;
  actions: DevtoolsActions | null;
  run: RunAction;
  commit: (action: () => void | Promise<void> | undefined) => void;
  onRotate: (generation: string) => void;
}): ReactNode {
  if (stats === null) {
    return <p className="blaze-devtools__empty">This cache has no persistence adapter.</p>;
  }
  return (
    <div>
      <div className="blaze-devtools__cards">
        <Card label="enabled" value={String(stats.enabled)} />
        <Card label="pending" value={stats.pending} />
        <Card label="flushes" value={stats.flushes} />
        <Card label="records written" value={stats.recordsWritten} />
        <Card label="errors" value={stats.errors} />
        <Card label="rotations" value={stats.rotations} />
      </div>
      <div className="blaze-devtools__section">
        <h3>Storage actions</h3>
        <div className="blaze-devtools__row">
          <button type="button" onClick={() => run('flush', () => commit(() => actions?.flush()))}>
            Flush
          </button>
          <button
            type="button"
            onClick={() => run('hydrate', () => commit(() => actions?.hydrate()))}
          >
            Hydrate
          </button>
        </div>
        <form
          className="blaze-devtools__row"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const generation = String(data.get('generation') ?? '').trim();
            if (generation.length > 0) onRotate(generation);
          }}
        >
          <label>
            generation
            <input name="generation" placeholder="user-42" />
          </label>
          <button type="submit">Rotate</button>
        </form>
      </div>
    </div>
  );
}
