<script lang="ts">
  import { untrack, type Snippet } from 'svelte';

  import { browser } from '$app/environment';
  import { setBlazeKitContext } from '@blaze-cache/sveltekit';

  import { cache } from '$lib/blaze';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();

  // One call, both halves of the contract: the browser stages `data.blaze` beside the
  // real cache (insert-if-absent — a live value is never clobbered) and installs it
  // into Svelte's context; SSR gets a fresh per-request facade over the same records.
  // Either way the first client pass paints exactly what the server painted. The initial
  // snapshot is the point of this call — later flushes arrive through the effect below —
  // so the read is deliberately untracked.
  const blaze = setBlazeKitContext({
    browser,
    cache,
    snapshot: untrack(() => data.blaze),
  });

  // The layout outlives client-side navigations: `data` changes without re-running
  // initialisation, so this is where the next reader gets its records. Restore is
  // insert-if-absent and idempotent, so it is free to fire on every flush — including
  // the first, which repeats the initial staging at no cost.
  $effect.pre(() => {
    blaze.restore(data.blaze);
  });
</script>

{@render children()}
