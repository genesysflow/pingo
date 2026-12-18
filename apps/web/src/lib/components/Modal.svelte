<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  let {
    title,
    close,
    children,
    wide = false,
    top = false,
  }: { title: string; close: () => void; children: Snippet; wide?: boolean; top?: boolean } = $props();
  let element: HTMLDivElement;
  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    // Prefer a field over the close button, which comes first in the DOM.
    (
      element.querySelector<HTMLElement>('[data-autofocus]') ??
      element.querySelector<HTMLElement>('input:not([type=file]), textarea, select') ??
      element.querySelector<HTMLElement>('button')
    )?.focus();
    return () => previous?.focus();
  });
  function keydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
    if (e.key === 'Tab') {
      const nodes = [
        ...element.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea, select, a[href], [tabindex="0"]',
        ),
      ].filter((n) => n.tabIndex >= 0 && n.getClientRects().length);
      const first = nodes[0],
        last = nodes.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
  }
</script>

<div
  class="modal-backdrop"
  class:top
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  <div
    class="modal"
    class:wide
    role="dialog"
    aria-modal="true"
    aria-label={title}
    tabindex="-1"
    bind:this={element}
    onkeydown={keydown}
  >
    <div class="modal-title">
      <h2>{title}</h2>
      <button class="icon-button" onclick={close} aria-label="Close dialog"><Icon name="close" /></button>
    </div>
    {@render children()}
  </div>
</div>
