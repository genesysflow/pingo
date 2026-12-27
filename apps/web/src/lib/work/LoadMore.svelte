<script lang="ts">
  // The end of a list with more to show: asks for it as it comes near the screen. A filter that leaves few
  // cards brings it into view too, so filters end up covering the whole column.
  import type { Snippet } from 'svelte';
  let {
    step,
    more,
    children,
  }: {
    /** Changes whenever more arrived. Asking again waits for that. */
    step: unknown;
    more: () => void;
    children?: Snippet;
  } = $props();
</script>

<p
  {@attach (el) => {
    // Each step starts a new observer, which reports again if this is still near the screen.
    void step;
    const seen = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && more(), {
      root: el.closest('[data-scroller]'),
      rootMargin: '600px 0px',
    });
    seen.observe(el);
    return () => seen.disconnect();
  }}
>
  {@render children?.()}
</p>

<style>
  p {
    margin: 0;
    padding: 6px 8px 10px;
    font-size: 12px;
    text-align: center;
    color: var(--faint);
  }
</style>
