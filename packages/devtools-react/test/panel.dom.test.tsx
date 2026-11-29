/**
 * Real-DOM interaction tests for the panel (Vitest + Testing Library).
 *
 * The `.test.mjs` suite covers the headless store and SSR markup; these tests click the
 * actual buttons, type into the form and verify that a mutation reaches the cache AND the
 * paged table afterwards — the two bugs the DOM-only view could not have caught.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { DevtoolsPanel } from '../dist/index.js';

interface Row {
  key: string;
  tags: string[];
  ttlMs: number | null;
  expiresAt: number | null;
  storedAt: number;
  size: number;
}

const row = (key: string, extra: Partial<Row> = {}): Row => ({
  key,
  tags: [],
  ttlMs: null,
  expiresAt: null,
  storedAt: 0,
  size: 10,
  ...extra,
});

/** A cache-like whose `scan()` reads a "disk" that only `flush()` updates. */
function fakeCache(initialRows: Row[] = []) {
  const memory = new Map<
    string,
    { key: string; value: unknown; ttlMs: number | null; tags: string[] }
  >();
  const disk = new Map<string, Row>(initialRows.map((item) => [item.key, item]));
  const listeners = new Set<(event: { type: string; key?: string }) => void>();
  const calls = {
    set: [] as Array<{ key: string; value: unknown; meta: { ttlMs?: number; tags?: string[] } }>,
    clear: 0,
    prune: 0,
    touch: 0,
    delete: 0,
    flush: 0,
    rotate: [] as string[],
  };

  const persistence = {
    enabled: true,
    generation: '',
    stats: () => ({
      enabled: true,
      pending: 0,
      flushes: calls.flush,
      recordsWritten: 0,
      errors: 0,
    }),
    async flush() {
      calls.flush += 1;
      for (const [key, entry] of memory) {
        disk.set(key, row(key, { ttlMs: entry.ttlMs, tags: entry.tags }));
      }
    },
    async clear() {},
    async hydrate() {},
    async rotate(generation: string) {
      calls.rotate.push(generation);
    },
    async scan(_filter: unknown, options: { cursor?: string; limit: number }) {
      const keys = [...disk.keys()].sort();
      const at = options.cursor === undefined ? 0 : keys.indexOf(options.cursor) + 1;
      const pageKeys = keys.slice(at, at + options.limit);
      const more = at + options.limit < keys.length;
      return {
        rows: pageKeys.map((key) => disk.get(key)!),
        nextCursor: more ? pageKeys[pageKeys.length - 1]! : null,
        truncated: more,
      };
    },
  };

  const cache = {
    calls,
    listeners,
    onCalls: 0,
    on(listener: (event: { type: string; key?: string }) => void) {
      cache.onCalls += 1;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    off(listener: (event: { type: string; key?: string }) => void) {
      listeners.delete(listener);
    },
    fire(type: string, key?: string) {
      for (const listener of [...listeners]) listener({ type, key });
    },
    stats: () => ({
      hits: 1,
      misses: 0,
      evictions: 0,
      expirations: 0,
      invalidations: 0,
      size: memory.size,
      capacity: 100,
      hitRate: 1,
    }),
    size: () => memory.size,
    capacity: () => 100,
    keys: () => [...memory.keys()],
    entry: (key: string) => memory.get(key),
    entries: () => [...memory.values()],
    ttl: (key: string) => memory.get(key)?.ttlMs ?? null,
    tagsOf: (key: string) => memory.get(key)?.tags ?? [],
    peek: (key: string) => memory.get(key)?.value,
    set(key: string, value: unknown, meta: { ttlMs?: number; tags?: string[] } = {}) {
      memory.set(key, { key, value, ttlMs: meta.ttlMs ?? null, tags: meta.tags ?? [] });
      calls.set.push({ key, value, meta });
    },
    delete(key: string) {
      calls.delete += 1;
      return memory.delete(key);
    },
    clear() {
      calls.clear += 1;
      memory.clear();
    },
    invalidateTags() {
      return [];
    },
    prune() {
      calls.prune += 1;
      return [];
    },
    touch() {
      calls.touch += 1;
      return true;
    },
    resetStats() {},
    persistence,
  };
  return cache;
}

describe('DevtoolsPanel — DOM interactions', () => {
  it('renders nothing and attaches no listener when explicitly disabled', () => {
    const cache = fakeCache();
    const { container } = render(<DevtoolsPanel cache={cache} enabled={false} defaultOpen />);
    expect(container.innerHTML).toBe('');
    expect(cache.onCalls).toBe(0);
  });

  it('opens with the toggle button and switches tabs', async () => {
    const user = userEvent.setup();
    render(<DevtoolsPanel cache={fakeCache()} enabled shortcut="ctrl+shift+k" />);
    expect(screen.queryByRole('tab')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Toggle Blaze Cache devtools/i }));
    expect(screen.getByRole('tab', { name: 'overview' })).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: 'entries' }));
    expect(screen.getByLabelText('key')).toBeTruthy();
    expect(screen.getByLabelText('parse')).toBeTruthy();
  });

  it('stores plain text and shows the new row in the paged table', async () => {
    const user = userEvent.setup();
    const cache = fakeCache();
    render(<DevtoolsPanel cache={cache} enabled defaultOpen />);
    await user.click(screen.getByRole('tab', { name: 'entries' }));

    await user.type(screen.getByLabelText('key'), 'note');
    await user.type(screen.getByLabelText('value'), 'nothing special');
    await user.selectOptions(screen.getByLabelText('parse'), 'text');
    await user.click(screen.getByRole('button', { name: 'Set' }));

    await waitFor(() => expect(cache.calls.set.at(-1)?.value).toBe('nothing special'));
    // `parse` is a devtools-only option: the action layer consumes it and never forwards
    // it to the cache's SetOptions.
    expect(cache.calls.set.at(-1)?.meta).not.toHaveProperty('parse');
    // The row appears only after the pending write is flushed and scan() re-read.
    await waitFor(() => expect(screen.getByRole('button', { name: 'note' })).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('gates clear behind a confirmation', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const cache = fakeCache([row('user:1')]);
    render(<DevtoolsPanel cache={cache} enabled defaultOpen />);

    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(cache.calls.clear).toBe(0);

    confirmSpy.mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(cache.calls.clear).toBe(1));
  });

  it('runs touch and delete from the entry table', async () => {
    const user = userEvent.setup();
    const cache = fakeCache([row('user:1')]);
    render(<DevtoolsPanel cache={cache} enabled defaultOpen />);
    await user.click(screen.getByRole('tab', { name: 'entries' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'user:1' })).toBeTruthy());

    await user.click(screen.getAllByRole('button', { name: 'touch' })[0]!);
    await user.click(screen.getAllByRole('button', { name: 'delete' })[0]!);

    expect(cache.calls.touch).toBe(1);
    expect(cache.calls.delete).toBe(1);
  });

  it('pages through scan() with Load more', async () => {
    const user = userEvent.setup();
    const cache = fakeCache([row('a'), row('b'), row('c')]);
    render(<DevtoolsPanel cache={cache} enabled defaultOpen maxEntries={2} />);
    await user.click(screen.getByRole('tab', { name: 'entries' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'a' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'c' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'c' })).toBeTruthy());
  });

  it('toggles with the keyboard shortcut', () => {
    render(<DevtoolsPanel cache={fakeCache()} enabled shortcut="ctrl+shift+k" />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('tab', { name: 'overview' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('confirms rotation before touching the persistence generation', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const cache = fakeCache();
    render(<DevtoolsPanel cache={cache} enabled defaultOpen />);
    await user.click(screen.getByRole('tab', { name: 'persistence' }));
    await user.type(screen.getByLabelText('generation'), 'user-42');
    await user.click(screen.getByRole('button', { name: 'Rotate' }));
    expect(cache.calls.rotate).toEqual([]);
  });
});
