<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    boardId,
    columnId,
    name,
    available,
    embedded,
    children,
  }: {
    boardId: string;
    columnId: string;
    name: string;
    available: number;
    embedded: boolean;
    children: Snippet;
  } = $props();

  const key = $derived(`pingo-column:${boardId}:${columnId}:${embedded ? 'embed' : 'board'}`);
  function read(key: string) {
    try {
      const n = Number(localStorage.getItem(key));
      if (n > 0 && n <= 100) return n;
    } catch {
      /* Local storage may be disabled. */
    }
    return null;
  }

  // Keep the preferred percentage when a narrow viewport forces a wider minimum.
  let preferred = $derived(read(key));
  const minPixels = 192;
  const minimum = $derived(Math.min(100, Math.ceil((minPixels * 100) / available)));
  const pixels = $derived(embedded ? 230 : 264);
  const percent = $derived(Math.max(minimum, preferred ?? Math.min(100, (pixels * 100) / available)));
  let drag = $state<{ id: number; x: number; start: number; previous: number | null } | null>(null);

  function save() {
    try {
      if (preferred === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(preferred));
    } catch {
      /* Keep the width for this session. */
    }
  }
  function start(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0 || !available) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, start: percent, previous: preferred };
  }
  function move(e: PointerEvent) {
    if (drag?.id !== e.pointerId || !available) return;
    preferred = Math.max(minimum, Math.min(100, drag.start + ((e.clientX - drag.x) * 100) / available));
  }
  function finish(e: PointerEvent) {
    if (drag?.id !== e.pointerId) return;
    if (e.type === 'pointerup') save();
    else preferred = drag.previous;
    drag = null;
  }
  function reset() {
    preferred = null;
    save();
  }
  function adjust(e: KeyboardEvent) {
    if (drag) return;
    const step = e.shiftKey ? 5 : 1;
    switch (e.key) {
      case 'ArrowLeft':
        preferred = Math.max(minimum, Math.round(percent) - step);
        break;
      case 'ArrowRight':
        preferred = Math.min(100, Math.round(percent) + step);
        break;
      case 'Home':
        preferred = minimum;
        break;
      case 'End':
        preferred = 100;
        break;
      case 'Enter':
        reset();
        break;
      default:
        return;
    }
    e.preventDefault();
    save();
  }
</script>

<section
  class="work-column"
  aria-label={name}
  style:flex-basis={available ? `${percent}%` : `${pixels}px`}
  class:embedded
  class:resizing={drag !== null}
>
  {@render children()}
  <div
    class="grip"
    role="slider"
    tabindex="0"
    aria-label={`Width of ${name}`}
    aria-valuemin={minimum}
    aria-valuemax="100"
    aria-valuenow={Math.round(percent)}
    aria-valuetext={`${Math.round(percent)}% of board`}
    title="Drag to resize · Double-click or press Enter to reset"
    onpointerdown={start}
    onpointermove={move}
    onpointerup={finish}
    onpointercancel={finish}
    onlostpointercapture={finish}
    ondblclick={reset}
    onkeydown={adjust}
  >
    <span>{Math.round(percent)}%</span>
  </div>
</section>

<style>
  .work-column {
    position: relative;
    flex: none;
    min-width: 0;
    max-height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--raised);
    border-radius: 12px;
  }
  .embedded {
    max-height: 380px;
  }
  .resizing {
    box-shadow: inset -2px 0 var(--accent);
    user-select: none;
  }
  .grip {
    position: absolute;
    top: 0;
    right: 0;
    width: 36px;
    height: 40px;
    display: grid;
    place-items: center;
    cursor: col-resize;
    touch-action: none;
    user-select: none;
    border-radius: 8px;
    color: var(--faint);
  }
  .grip::before {
    content: '';
    width: 6px;
    height: 14px;
    border-inline: 2px solid;
    border-radius: 1px;
  }
  .grip:hover,
  .grip:focus-visible,
  .resizing .grip {
    color: var(--accent);
  }
  .grip span {
    display: none;
    position: absolute;
    right: 32px;
    padding: 3px 7px;
    border-radius: 6px;
    background: var(--text);
    color: var(--surface);
    font: 600 12px/1.4 var(--font-mono);
    pointer-events: none;
  }
  .resizing span,
  .grip:focus-visible span {
    display: block;
  }
  @media (pointer: coarse) {
    .grip {
      width: 44px;
      height: 44px;
      right: -5px;
    }
  }
</style>
