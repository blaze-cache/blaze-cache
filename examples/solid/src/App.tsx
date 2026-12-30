import { For, Show, createSignal, onCleanup } from 'solid-js'
import type { QueryValueRow } from '@blaze-cache/core'
import { multiplexerStats, purgeKind } from '@blaze-cache/integration-core'
import {
  createBlazeAsyncValue,
  createBlazeQuery,
  createBlazeValue,
  useBlaze,
} from '@blaze-cache/solid'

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
  const { cache } = useBlaze<Todo>()
  const [draft, setDraft] = createSignal('')

  // The getter form of the filter: `pageSize` is reactive state, so flipping it changes
  // the filter's *content* and the subscription follows — no unmount, no remount.
  const [pageSize, setPageSize] = createSignal(PAGE)

  const todos = createBlazeQuery<Todo>(
    () => ({
      prefix: 'todos:',
      limit: pageSize(),
      includeValues: true,
      maxEntries: pageSize(),
      maxValueBytes: 64 * 1024,
      withTotal: true,
    }),
    { tiered },
  )

  const add = (): void => {
    const text = draft().trim()
    if (!text) return
    setDraft('')
    cache.set(todoKey(), { text, done: false }, { tags: [TAGS.todos] })
  }

  return (
    <section class="panel" aria-labelledby="todos-title">
      <h2 id="todos-title">
        Todos <span class="badge badge-hit">createBlazeQuery</span>
      </h2>

      {todos().status === 'pending' && <p class="muted">Fetching the first page…</p>}
      {todos().status === 'error' && <p class="error">{String(todos().error)}</p>}

      {todos().status === 'ready' && (
        <ul>
          <For each={todos().items}>
            {(item) =>
              'value' in item ? (
                <TodoRow row={item} />
              ) : (
                // `includeValues` off would hand back metadata only — the demo keeps it on.
                <li class="muted">{item.key}</li>
              )
            }
          </For>
        </ul>
      )}

      <div class="row">
        <input
          type="text"
          value={draft()}
          placeholder="new todo"
          aria-label="new todo"
          onInput={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') add()
          }}
        />
        <button type="button" onClick={add} disabled={!draft().trim()}>
          Add
        </button>
        <button type="button" onClick={() => setPageSize(5)} aria-pressed={pageSize() === 5}>
          5 / page
        </button>
        <button type="button" onClick={() => setPageSize(10)} aria-pressed={pageSize() === 10}>
          10 / page
        </button>
        <button
          type="button"
          onClick={() => todos().loadMore()}
          disabled={todos().nextCursor === null}
        >
          Load more
        </button>
        <button type="button" onClick={() => todos().refresh()}>
          Refresh
        </button>
      </div>

      <p class="muted">
        {todos().status === 'ready' && (
          <>
            {todos().items.length}
            {todos().total === undefined ? '' : ` of ${todos().total}`} shown
            {todos().truncated ? ' — the byte/row cap cut this page short' : ''}
            {todos().nextCursor === null ? ' — last page' : ''}
            {tiered ? ' · read through queryAsync() from disk' : ''}
            {' · '}
            {pageSize()} per page
          </>
        )}
      </p>
    </section>
  )
}

/** One row: toggling writes a *new* object, because the row holds the cache's own one. */
function TodoRow(props: { row: QueryValueRow<Todo> }) {
  const { cache } = useBlaze<Todo>()

  const toggle = (): void => {
    const { key, value } = props.row
    cache.set(key, { ...value, done: !value.done }, { tags: [TAGS.todos] })
  }

  return (
    <li class="row">
      <button type="button" onClick={toggle} aria-pressed={props.row.value.done}>
        {props.row.value.done ? '✓ done' : '○ open'}
      </button>
      <span class={props.row.value.done ? 'muted' : undefined}>{props.row.value.text}</span>
      <Show when={cache.peek(props.row.key) === props.row.value}>
        <span class="badge badge-hit">same object</span>
      </Show>
    </li>
  )
}

function NoticePanel() {
  const { cache } = useBlaze<string>()
  const notice = createBlazeValue<string>(NOTICE_KEY)
  const [draft, setDraft] = createSignal('')

  const save = (): void => {
    const text = draft().trim()
    if (!text) return
    setDraft('')
    cache.set(NOTICE_KEY, text, { tags: [TAGS.notice] })
  }

  return (
    <section class="panel" aria-labelledby="notice-title">
      <h2 id="notice-title">
        A single value <span class="badge badge-hit">createBlazeValue</span>
      </h2>
      <p>
        {notice() ?? 'nothing stored yet'}
        {/* The accessor reads the cache's own reference back — a badge only appears while
            the signal still holds exactly the object `peek()` returns. */}
        <Show when={notice() !== undefined && cache.peek(NOTICE_KEY) === notice()}>
          <span class="badge badge-hit">same object</span>
        </Show>
      </p>
      <div class="row">
        <input
          type="text"
          value={draft()}
          placeholder="rewrite the notice"
          aria-label="notice text"
          onInput={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') save()
          }}
        />
        <button type="button" onClick={save} disabled={!draft().trim()}>
          Save
        </button>
        <button type="button" onClick={() => cache.delete(NOTICE_KEY)}>
          Delete
        </button>
      </div>
      <p class="muted">
        The line above reads the cache's live reference — no clone, no proxy — and only this key's
        subscribers update when it changes.
      </p>
    </section>
  )
}

function ProfileCard() {
  const { cache } = useBlaze<Profile>()
  const state = createBlazeAsyncValue<Profile>(PROFILE_KEY, { load: loadProfile })

  // No <Suspense>: Solid's Suspense pairs with createResource, and this accessor is a
  // plain signal over the shared pending/ready/error machine — branch on `status`.
  return (
    <Show
      when={state().status === 'ready' ? state().value : undefined}
      fallback={
        state().status === 'error' ? (
          <div>
            <p class="error">{String(state().error)}</p>
            <div class="row">
              {/* Dropping the key makes the state `pending` again: refetch, resume. */}
              <button type="button" onClick={() => cache.delete(PROFILE_KEY)}>
                Try again
              </button>
            </div>
          </div>
        ) : (
          <p class="muted">Loading the profile…</p>
        )
      }
    >
      {(profile) => (
        <div>
          <p>
            <strong>{profile().name}</strong> — {profile().role}
          </p>
          <p class="muted">
            fetched {new Date(profile().fetchedAt).toLocaleTimeString()} · server hits{' '}
            {profile().serverHits}
            {state().stale ? ' · stale' : ''}
          </p>
          <div class="row">
            <button type="button" onClick={() => cache.delete(PROFILE_KEY)}>
              Refetch
            </button>
          </div>
        </div>
      )}
    </Show>
  )
}

function ControlPanel() {
  const { cache, onError } = useBlaze()
  const [log, setLog] = createSignal<string[]>([])
  const [sample, setSample] = createSignal({
    stats: cache.stats(),
    mux: multiplexerStats(cache),
  })

  // Sampled rather than derived: hits move on every read anywhere in the tree, so a
  // memo that only re-ran on mutation would be stale by construction. `onCleanup` is
  // Solid's teardown — the interval dies with this component's owner.
  const timer = window.setInterval(() => {
    setSample({ stats: cache.stats(), mux: multiplexerStats(cache) })
  }, 500)
  onCleanup(() => window.clearInterval(timer))

  // The imperative verbs live on the cache itself — Solid has no imperative hooks, the
  // context hands you the instance. Failures are reported through the provider's
  // `onError` (source `'imperative'`) and resolve to an empty result rather than
  // throwing: these run in event handlers with nowhere to propagate to.
  function attempt<T>(run: () => T, fallback: T): T {
    try {
      return run()
    } catch (error) {
      onError(error, 'imperative')
      return fallback
    }
  }

  // Solid's setter returns the updater's result (not void), hence the block body.
  const note = (message: string): void => {
    setLog((previous) => [message, ...previous].slice(0, 6))
  }

  const stats = () => sample().stats
  const mux = () => sample().mux

  return (
    <section class="panel" aria-labelledby="control-title">
      <h2 id="control-title">Imperative verbs</h2>

      <div class="row">
        <button
          type="button"
          onClick={() =>
            note(
              `kind('${TAGS.todos}') → ${attempt(() => purgeKind(cache, TAGS.todos), []).length} keys`,
            )
          }
        >
          Purge the todos kind
        </button>
        <button
          type="button"
          onClick={() => {
            attempt(() => cache.invalidateTags(TAGS.notice), [])
            note(`tags('${TAGS.notice}') → notice dropped`)
          }}
        >
          Purge the notice tag
        </button>
        <button
          type="button"
          onClick={() => {
            attempt(() => cache.clear(), undefined)
            note('all() → cache emptied')
          }}
        >
          Purge everything
        </button>
        <button
          type="button"
          onClick={() => {
            void cache.flush().then(
              () => note('flush() → queued writes landed'),
              (error: unknown) => note(`flush() failed: ${String(error)}`),
            )
          }}
        >
          Flush to IndexedDB
        </button>
      </div>

      <Show when={log().length > 0}>
        <ol class="log" aria-live="polite" aria-label="imperative log">
          <For each={log()}>{(entry) => <li>{entry}</li>}</For>
        </ol>
      </Show>

      <dl class="stats">
        <dt>hits / misses</dt>
        <dd>
          {stats().hits} / {stats().misses} ({(stats().hitRate * 100).toFixed(1)}%)
        </dd>
        <dt>entries</dt>
        <dd>
          {stats().size} / {stats().capacity}
        </dd>
        <dt>evictions / expirations</dt>
        <dd>
          {stats().evictions} / {stats().expirations}
        </dd>
        <dt>invalidations</dt>
        <dd>{stats().invalidations}</dd>
        <dt>open views</dt>
        <dd>
          {mux().views} value/tag/query · {mux().asyncKeys} async · {mux().watchedTags} tags
        </dd>
      </dl>

      <p class="muted">
        Every accessor on this page shares one wildcard listener per cache — the counts above are
        what the multiplexer is actually holding right now.
      </p>
    </section>
  )
}

export default function App() {
  return (
    <main class="layout">
      <header>
        <h1>Blaze Cache — Solid</h1>
        <p>
          <code>@blaze-cache/solid</code> on top of <code>@blaze-cache/integration-core</code>: a
          client-only provider and signal-backed value/query/async accessors, all reading one
          WebAssembly cache. Every accessor registers <code>onCleanup</code> — disposing the owner
          that created it releases the subscription.
        </p>
        <p class="muted">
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

      <section class="panel" aria-labelledby="profile-title">
        <h2 id="profile-title">
          An async value <span class="badge badge-stale">createBlazeAsyncValue</span>
        </h2>
        <p class="muted">
          The card below fetches a fake profile (400 ms of artificial latency) through the
          accessor's loader and stores it by reference, so a later read is a cache hit. There is no{' '}
          <code>&lt;Suspense&gt;</code> here — Solid's Suspense pairs with{' '}
          <code>createResource</code>, and this accessor is a plain signal, so it branches on{' '}
          <code>status</code> instead.
        </p>
        <ProfileCard />
      </section>

      <ControlPanel />
    </main>
  )
}
