/** 0.5.0-beta.2 devtools-react: SSR-safe rendering and the presentational surface. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';

import {
  DevtoolsPanel,
  Entries,
  Feed,
  Overview,
  PersistencePanel,
  SetForm,
} from '../dist/index.js';

/** Minimal structural cache: SSR never runs effects, so no action is ever performed. */
function fakeCache() {
  const listeners = new Set();
  return {
    onCalls: 0,
    on(listener) {
      this.onCalls += 1;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    off(listener) {
      listeners.delete(listener);
    },
    stats: () => ({ hits: 1, misses: 0, size: 0, capacity: 10, hitRate: 1 }),
    size: () => 0,
    capacity: () => 10,
    keys: () => [],
    entry: () => undefined,
    entries: () => [],
    ttl: () => null,
    tagsOf: () => [],
  };
}

const stats = {
  hits: 42,
  misses: 8,
  evictions: 2,
  expirations: 1,
  invalidations: 0,
  size: 3,
  capacity: 100,
  hitRate: 0.84,
};
const persistence = {
  enabled: true,
  generation: '',
  hydrates: 1,
  restored: 3,
  skipped: 0,
  flushes: 5,
  recordsWritten: 12,
  aborted: 0,
  rotations: 1,
  errors: 0,
  lastError: null,
  lastFlushAt: 1,
  lastHydrateAt: 2,
  pending: 2,
};
const snapshot = { kind: 'snapshot', payload: { stats, persistence } };
const noop = () => {};

describe('DevtoolsPanel', () => {
  it('renders nothing and attaches nothing when explicitly disabled', () => {
    const cache = fakeCache();
    const html = renderToString(h(DevtoolsPanel, { cache, enabled: false, defaultOpen: true }));
    assert.equal(html, '');
    assert.equal(cache.onCalls, 0);
  });

  it('renders the scoped stylesheet, toggle and all four tabs without a DOM', () => {
    const html = renderToString(
      h(DevtoolsPanel, { cache: fakeCache(), enabled: true, defaultOpen: true, label: 'demo' }),
    );
    assert.match(html, /blaze-devtools--bottom-right/);
    assert.match(html, /data-blaze-devtools/);
    assert.match(html, /Toggle Blaze Cache devtools/);
    for (const tab of ['overview', 'entries', 'events', 'persistence']) {
      assert.match(html, new RegExp(`>${tab}</button>`));
    }
    assert.doesNotMatch(
      html,
      /<ul class="blaze-devtools__tablist"/,
      'single-tab panel has no tab list',
    );
  });

  it('renders the cross-tab tab list when a namespace is configured', () => {
    const channel = { postMessage() {}, onmessage: null, close() {} };
    const html = renderToString(
      h(DevtoolsPanel, {
        cache: fakeCache(),
        enabled: true,
        defaultOpen: true,
        crossTab: { namespace: 'ssr', channel },
      }),
    );
    assert.match(html, /<ul class="blaze-devtools__tablist"/);
    assert.match(html, /This tab/);
    assert.match(html, /no caches/, 'this tab reports an empty selector honestly');
    assert.doesNotMatch(
      html,
      /more <!-- -->tabs<!-- --> not shown/,
      'no overflow note without an overflow',
    );
  });
});

describe('presentational components', () => {
  it('overview shows the stats cards and the guarded actions', () => {
    const html = renderToString(
      h(Overview, { snapshot, actions: null, run: noop, commit: noop, onRefresh: noop }),
    );
    for (const label of [
      'hits',
      'misses',
      'hit rate',
      'size / capacity',
      'pending flushes',
      'storage errors',
    ]) {
      assert.match(html, new RegExp(label));
    }
    assert.match(html, /84%/);
    assert.match(html, /Invalidate/);
    assert.doesNotMatch(
      html,
      /<ul class="blaze-devtools__tablist"/,
      'no cross-tab props, no tab list',
    );
  });

  it('overview renders the tab list with summaries, the cap note and the viewing banner', () => {
    const tabs = [
      {
        tabId: 'tab-remote-1',
        caches: [{ cacheId: 'c1', clientId: 'cl1', label: 'secondary' }],
        snapshot: { payload: { stats, size: 3, capacity: 100 } },
        seenAt: 1_700_000_000_000,
      },
    ];
    const html = renderToString(
      h(Overview, {
        snapshot: null,
        actions: null,
        run: noop,
        commit: noop,
        onRefresh: noop,
        caches: [{ cacheId: 'c0', label: 'primary', size: 1, capacity: 10, selected: true }],
        tabs,
        hiddenTabs: 2,
        targetTab: 'tab-remote-1',
        crossTabEnabled: true,
        onSelectTab: noop,
      }),
    );
    // React splits JSX text at expressions with comment markers; assert on plain text.
    const text = html.replace(/<!--.*?-->/g, '');
    assert.match(text, /This tab/);
    assert.match(text, /primary/);
    assert.match(text, /tab-remote-1/);
    assert.match(text, /secondary/);
    assert.match(text, /3\/100 entries/);
    assert.match(text, /2 more tabs not shown \(maxTabs cap\)/);
    assert.match(text, /Viewing tab-remote-1/);
    assert.match(text, /Back to this tab/);
  });

  it('event feed filters and renders keys with tab attribution', () => {
    const events = [
      { type: 'set', key: 'user:1', ts: 1700000000000, tabId: 'tab-one', clientId: 'client-one' },
      { type: 'clear', ts: 1700000000001, tabId: 'tab-one', clientId: 'client-one' },
    ];
    const html = renderToString(h(Feed, { events, filter: 'all', onFilter: noop }));
    assert.match(html, /user:1/);
    assert.match(html, /clear/);
    assert.match(html, /tab-o/);
  });

  it('feed renders the last maxEvents rows and keeps the historical default', () => {
    const events = Array.from({ length: 5 }, (_, index) => ({
      type: 'set',
      key: `k${index}`,
      ts: 1_700_000_000_000 + index,
      tabId: 'tab-one',
      clientId: 'client-one',
    }));
    const countItems = (html) => (html.match(/<li/g) ?? []).length;

    const all = renderToString(h(Feed, { events, filter: 'all', onFilter: noop }));
    assert.equal(countItems(all), 5, 'the default cap still shows everything here');

    const capped = renderToString(h(Feed, { events, filter: 'all', onFilter: noop, maxEvents: 2 }));
    assert.equal(countItems(capped), 2, 'maxEvents bounds what the feed renders');
    assert.match(capped, />k4</, 'the newest events are the ones kept');
    assert.doesNotMatch(capped, />k0</, 'the oldest events are the ones dropped');
  });

  it('entry table shows keys, tags, paging and the summary inspector', () => {
    const rows = [
      { key: 'user:1', tags: ['user'], ttlMs: 5000, expiresAt: null, storedAt: 0, size: 128 },
      { key: '[redacted]', tags: [], ttlMs: null, expiresAt: null, storedAt: 0, size: 4 },
    ];
    const html = renderToString(
      h(
        Entries,
        {
          rows,
          now: Date.now(),
          inspector: {
            kind: 'object',
            name: 'Object',
            entries: [['name', { kind: 'string', value: 'Ada' }]],
          },
          selectedKey: 'user:1',
          nextCursor: 'user:1',
          loading: false,
          onSelect: noop,
          onLoadMore: noop,
          onTouch: noop,
          onDelete: noop,
          onEdit: noop,
        },
        h(SetForm, { onSubmit: noop }),
      ),
    );
    assert.match(html, /user:1/);
    assert.match(html, /blaze-devtools__tag/);
    assert.match(html, /Load more/);
    assert.match(html, /value inspector/);
    assert.match(html, /Set entry/);
    assert.doesNotMatch(html, /aria-hidden/, 'a table that fits renders every row with no spacer');
    // A redacted row has no per-key buttons — the label is not a usable cache key.
    const redactedCell = html.split('[redacted]')[1] ?? '';
    assert.doesNotMatch(redactedCell.slice(0, 400), /delete/);
  });

  it('windows a long entry table instead of rendering every loaded row', () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      key: `k${index}`,
      tags: [],
      ttlMs: null,
      expiresAt: null,
      storedAt: 0,
      size: 8,
    }));
    const html = renderToString(
      h(Entries, {
        rows,
        now: Date.now(),
        inspector: null,
        selectedKey: null,
        nextCursor: null,
        loading: false,
        onSelect: noop,
        onLoadMore: noop,
        onTouch: noop,
        onDelete: noop,
        onEdit: noop,
      }),
    );
    // Fallback measurement (SSR reports no layout): visible = ceil(260/38) = 7 rows plus
    // 10 overscan → 17 data rows, the header, and one spacer for the rest of the 100.
    const rendered = (html.match(/<tr/g) ?? []).length;
    assert.ok(rendered <= 20, `expected a windowed table, got ${rendered} <tr>s`);
    assert.match(html, />k0</, 'the top of the list is on screen');
    assert.doesNotMatch(html, />k99</, 'the far end of the list stays out of the DOM');
    assert.match(html, /aria-hidden="true"/, 'spacer rows stand in for the rest');
  });

  it('set form honours the chosen parse mode instead of a prefilled draft', () => {
    const html = renderToString(
      h(SetForm, {
        draft: { key: 'note', value: 'nothing special', parse: 'text' },
        onSubmit: noop,
      }),
    );
    assert.match(html, /value="text"/);
    assert.match(html, /selected/, 'the visible choice is the selected option');
    assert.match(html, /nothing special/);
  });

  it('persistence tab exposes flush/hydrate/rotate and the counters', () => {
    const html = renderToString(
      h(PersistencePanel, {
        stats: persistence,
        actions: null,
        run: noop,
        commit: noop,
        onRotate: noop,
      }),
    );
    assert.match(html, /pending/);
    assert.match(html, /Flush/);
    assert.match(html, /Hydrate/);
    assert.match(html, /Rotate/);
  });
});
