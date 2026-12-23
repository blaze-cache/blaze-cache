<script lang="ts">
  import { onMount } from 'svelte';

  import { blazeStore } from '@blaze-cache/svelte';
  import { readRestored } from '@blaze-cache/integration-core/snapshot';

  import { cache } from '$lib/blaze';
  import { NOTICE_KEY, TODOS_KEY, type Todo } from '$lib/data';

  // The compatibility store path: a readable over the shared subscription multiplexer,
  // reading through the context the layout installed — the per-request facade during
  // SSR, the real cache (with the restored snapshot overlay beside it) in the browser.
  // One component, both environments, the same values by the same reference rules.
  const todos = blazeStore<Todo[]>(TODOS_KEY);
  const notice = blazeStore<string>(NOTICE_KEY);

  // The hydration gate: the server paints `false`, the first client pass flips it once,
  // and nothing flips it back. Explicit strings keep the attribute present on both
  // sides — a missing attribute would not be a flip the recorder could see.
  let hydrated = $state(false);

  onMount(() => {
    hydrated = true;

    // Debug surface for the parity suite (e2e/ssr-parity.spec.ts):
    //   seeded(key) — the staged snapshot records beside the live cache. Restores are
    //     not writes, so `cache.peek` would not see them; `readRestored` reads the
    //     overlay on purpose.
    //   live(key)   — whether the *live* cache holds the key, which stays false: this
    //     example never writes, it only reads what the server bridged.
    ;(window as unknown as {
      __blaze?: { seeded: (key: string) => unknown; live: (key: string) => boolean };
    }).__blaze = {
      seeded: (key) => (cache === undefined ? undefined : readRestored(cache, key)),
      live: (key) => cache?.has(key) ?? false,
    };
  });
</script>

<div id="blaze-shell" data-hydrated={hydrated ? 'true' : 'false'}>
  <h1>blaze-cache × SvelteKit</h1>
  <p id="blaze-notice">{$notice ?? ''}</p>
  <ul id="blaze-todos">
    {#each $todos ?? [] as todo (todo.id)}
      <li data-done={todo.done ? 'true' : 'false'}>{todo.text}</li>
    {/each}
  </ul>
</div>
