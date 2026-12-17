import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import type { QueryValueRow } from '@blaze-cache/core'
import { multiplexerStats } from '@blaze-cache/integration-core'
import {
  useBlazeAsyncValue,
  useBlazeCache,
  useBlazeFlush,
  useBlazeInvalidate,
  useBlazeQueryState,
  useBlazeSet,
  useBlazeValue,
} from '@blaze-cache/react'

import {
  loadProfile,
  NOTICE_KEY,
  persistence,
  PROFILE_KEY,
  TAGS,
  tiered,
  todoKey,
} from './blaze.js'
import type { Profile, Todo } from './blaze.js'

/** Rows per page — deliberately small so `loadMore()` has somewhere to go. */
const PAGE = 5

/** Rebuilds the demo URL with one flag flipped; either flip reloads the page. */
function withOption(patch: Record<string, string>): string {
  const params = new URLSearchParams(window.location.search)
  for (const [name, value] of Object.entries(patch)) params.set(name, value)
  return `?${params.toString()}`
}

function TodosPanel() {
  const { cache } = useBlazeCache<Todo>()
  const [draft, setDraft] = useState('')

  const todos = useBlazeQueryState<Todo>(
    {
      prefix: 'todos:',
      limit: PAGE,
      includeValues: true,
      maxEntries: PAGE,
      maxValueBytes: 64 * 1024,
      withTotal: true,
    },
    { tiered },
  )

  const add = () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    cache.set(todoKey(), { text, done: false }, { tags: [TAGS.todos] })
  }

  const badge =
    todos.status === 'pending'
      ? 'badge badge-idle'
      : todos.status === 'error'
        ? 'badge badge-miss'
        : 'badge badge-hit'
  const badgeText = todos.status === 'ready' ? 'live' : todos.status

  return (
    <section className="panel" aria-labelledby="todos-title">
      <h2 id="todos-title">
        Todos <span className={badge}>{badgeText}</span>
      </h2>

      {todos.status === 'pending' && <p className="muted">Fetching the first page…</p>}
      {todos.status === 'error' && <p className="error">{String(todos.error)}</p>}

      {todos.status === 'ready' && (
        <ul>
          {todos.items.map((item) =>
            'value' in item ? (
              <TodoRow key={item.key} row={item} />
            ) : (
              // `includeValues` off would hand back metadata only — the demo keeps it on.
              <li key={item.key} className="muted">
                {item.key}
              </li>
            ),
          )}
        </ul>
      )}

      <div className="row">
        <input
          type="text"
          value={draft}
          placeholder="new todo"
          aria-label="new todo"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') add()
          }}
        />
        <button type="button" onClick={add} disabled={!draft.trim()}>
          Add
        </button>
        <button type="button" onClick={todos.loadMore} disabled={todos.nextCursor === null}>
          Load more
        </button>
        <button type="button" onClick={todos.refresh}>
          Refresh
        </button>
      </div>

      <p className="muted">
        {todos.status === 'ready' && (
          <>
            {todos.items.length}
            {todos.total === undefined ? '' : ` of ${todos.total}`} shown
            {todos.truncated ? ' — the byte/row cap cut this page short' : ''}
            {todos.nextCursor === null ? ' — last page' : ''}
            {tiered ? ' · read through queryAsync() from disk' : ''}
          </>
        )}
      </p>
    </section>
  )
}

/** One row: toggling writes a *new* object, because the row holds the cache's own one. */
function TodoRow({ row }: { row: QueryValueRow<Todo> }) {
  const { cache } = useBlazeCache<Todo>()
  const set = useBlazeSet<Todo>(row.key, { tags: [TAGS.todos] })
  const resident = cache.peek(row.key) === row.value

  return (
    <li className="row">
      <button
        type="button"
        onClick={() => set({ ...row.value, done: !row.value.done })}
        aria-pressed={row.value.done}
      >
        {row.value.done ? '✓ done' : '○ open'}
      </button>
      <span className={row.value.done ? 'muted' : undefined}>{row.value.text}</span>
      {resident && <span className="badge badge-hit">same object</span>}
    </li>
  )
}

function NoticePanel() {
  const { cache } = useBlazeCache<string>()
  const notice = useBlazeValue<string>(NOTICE_KEY)
  const setNotice = useBlazeSet<string>(NOTICE_KEY, { tags: [TAGS.notice] })
  const [draft, setDraft] = useState('')

  const save = () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    setNotice(text)
  }

  return (
    <section className="panel" aria-labelledby="notice-title">
      <h2 id="notice-title">
        A single value <span className="badge badge-hit">useBlazeValue</span>
      </h2>
      <p>{notice ?? 'nothing stored yet'}</p>
      <div className="row">
        <input
          type="text"
          value={draft}
          placeholder="rewrite the notice"
          aria-label="notice text"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') save()
          }}
        />
        <button type="button" onClick={save} disabled={!draft.trim()}>
          Save
        </button>
        <button type="button" onClick={() => cache.delete(NOTICE_KEY)}>
          Delete
        </button>
      </div>
      <p className="muted">
        The line above reads the cache's live reference — no clone, no proxy — and only this key's
        subscribers re-render when it changes.
      </p>
    </section>
  )
}

function ProfileCard() {
  const { cache } = useBlazeCache<Profile>()
  const state = useBlazeAsyncValue<Profile>(PROFILE_KEY, { suspense: true, load: loadProfile })

  if (state.status === 'error') {
    return (
      <div>
        <p className="error">{String(state.error)}</p>
        <div className="row">
          {/* Dropping the key makes the state `pending` again: suspend, refetch, resume. */}
          <button type="button" onClick={() => cache.delete(PROFILE_KEY)}>
            Try again
          </button>
        </div>
      </div>
    )
  }

  if (state.status !== 'ready' || state.value === undefined) {
    // Reached only when a load settled without data — a real fetch suspends above.
    return <p className="muted">No profile on the server.</p>
  }

  const profile = state.value
  return (
    <div>
      <p>
        <strong>{profile.name}</strong> — {profile.role}
      </p>
      <p className="muted">
        fetched {new Date(profile.fetchedAt).toLocaleTimeString()} · server hits{' '}
        {profile.serverHits}
        {state.stale ? ' · stale' : ''}
      </p>
      <div className="row">
        <button type="button" onClick={() => cache.delete(PROFILE_KEY)}>
          Refetch
        </button>
      </div>
    </div>
  )
}

function ControlPanel() {
  const { cache } = useBlazeCache()
  const invalidate = useBlazeInvalidate()
  const flush = useBlazeFlush()
  const [log, setLog] = useState<string[]>([])

  // Sampled rather than derived: hits move on every read anywhere in the tree, so a
  // re-render-triggered `useMemo` would only ever be as fresh as the last mutation.
  const [sample, setSample] = useState(() => ({
    stats: cache.stats(),
    mux: multiplexerStats(cache),
  }))
  useEffect(() => {
    const timer = window.setInterval(() => {
      setSample({ stats: cache.stats(), mux: multiplexerStats(cache) })
    }, 500)
    return () => window.clearInterval(timer)
  }, [cache])

  const note = useCallback((message: string) => {
    setLog((previous) => [message, ...previous].slice(0, 6))
  }, [])

  const { stats, mux } = sample
  const percent = stats.hitRate * 100

  return (
    <section className="panel" aria-labelledby="control-title">
      <h2 id="control-title">Imperative verbs</h2>

      <div className="row">
        <button
          type="button"
          onClick={() => note(`kind('${TAGS.todos}') → ${invalidate.kind(TAGS.todos).length} keys`)}
        >
          Purge the todos kind
        </button>
        <button
          type="button"
          onClick={() => {
            invalidate.tags(TAGS.notice)
            note(`tags('${TAGS.notice}') → notice dropped`)
          }}
        >
          Purge the notice tag
        </button>
        <button
          type="button"
          onClick={() => {
            invalidate.all()
            note('all() → cache emptied')
          }}
        >
          Purge everything
        </button>
        <button
          type="button"
          onClick={() => {
            void flush().then(
              () => note('flush() → queued writes landed'),
              (error: unknown) => note(`flush() failed: ${String(error)}`),
            )
          }}
        >
          Flush to IndexedDB
        </button>
      </div>

      {log.length > 0 && (
        <ol className="log" aria-live="polite" aria-label="imperative log">
          {log.map((entry, index) => (
            <li key={`${index}:${entry}`}>{entry}</li>
          ))}
        </ol>
      )}

      <dl className="stats">
        <dt>hits / misses</dt>
        <dd>
          {stats.hits} / {stats.misses} ({percent.toFixed(1)}%)
        </dd>
        <dt>entries</dt>
        <dd>
          {stats.size} / {stats.capacity}
        </dd>
        <dt>evictions / expirations</dt>
        <dd>
          {stats.evictions} / {stats.expirations}
        </dd>
        <dt>invalidations</dt>
        <dd>{stats.invalidations}</dd>
        <dt>open views</dt>
        <dd>
          {mux.views} value/tag/query · {mux.asyncKeys} async · {mux.watchedTags} tags
        </dd>
      </dl>

      <p className="muted">
        Every hook on this page shares one wildcard listener per cache — the counts above are what
        the multiplexer is actually holding right now.
      </p>
    </section>
  )
}

export default function App() {
  return (
    <main className="layout">
      <header>
        <h1>Blaze Cache — React</h1>
        <p>
          <code>@blaze-cache/react</code> on top of <code>@blaze-cache/integration-core</code>: a
          provider, reactive value/query/async hooks and the imperative verbs, all reading one
          WebAssembly cache. Rendered inside <code>StrictMode</code> on purpose — the double render
          must not double a load or leave a listener behind.
        </p>
        <p className="muted">
          persistence: <strong>{persistence ? 'on' : 'off'}</strong> —{' '}
          <a href={withOption({ persistence: persistence ? 'off' : 'on' })}>
            switch persistence {persistence ? 'off' : 'on'}
          </a>
          {' · '}tiered: <strong>{tiered ? 'on' : 'off'}</strong> —{' '}
          <a href={withOption({ tiered: tiered ? 'off' : 'on' })}>
            switch tiered {tiered ? 'off' : 'on'}
          </a>
          <br />
          tiered keeps values on disk and reads them through getAsync/queryAsync; turning either off
          reloads the page with a fresh cache.
        </p>
      </header>

      <TodosPanel />
      <NoticePanel />

      <section className="panel" aria-labelledby="profile-title">
        <h2 id="profile-title">
          A Suspense value <span className="badge badge-stale">useBlazeAsyncValue</span>
        </h2>
        <p className="muted">
          The card below fetches a fake profile (400 ms of artificial latency) inside a{' '}
          <code>&lt;Suspense&gt;</code> boundary and stores it by reference, so a later render is a
          cache read.
        </p>
        <Suspense fallback={<p className="muted">Loading the profile…</p>}>
          <ProfileCard />
        </Suspense>
      </section>

      <ControlPanel />
    </main>
  )
}
