<script lang="ts">
  // W0 prototype board: pointer drag lifted from the spike (rects measured once per drag, FLIP on every
  // card that shifts), click to peek, keyboard moves, quick-add per column and an undo toast.
  import { tick } from 'svelte';
  import { flip } from 'svelte/animate';
  import Avatar from '../components/Avatar.svelte';
  import Icon from '../components/Icon.svelte';
  import { statuses, priorities, type Task, type Work } from './store.svelte';
  import { workUi } from './ui.svelte';

  let { work, space, room }: { work: Work; space: string; room?: string } = $props();

  const columns = $derived(statuses.map((s) => ({ ...s, cards: work.column(space, s.id, room) })));

  type Drag = {
    card: Task;
    x: number;
    y: number;
    dx: number;
    dy: number;
    width: number;
    target: { column: number; index: number } | null;
  };
  let drag = $state<Drag | null>(null);
  let pressed: { card: Task; x: number; y: number; el: HTMLElement } | null = null;
  let bodies: HTMLElement[] = $state([]);
  let mids: number[][] = [];
  let rects: DOMRect[] = [];
  let adding = $state<string | null>(null),
    draft = $state('');
  let undo = $state<{ text: string; run: () => void } | null>(null),
    undoTimer: ReturnType<typeof setTimeout>;

  function remember(t: Task, text: string) {
    const was = { status: t.status, rank: t.rank };
    clearTimeout(undoTimer);
    undo = {
      text,
      run: () => {
        const cur = work.task(t.id);
        if (cur) Object.assign(cur, was);
        undo = null;
      },
    };
    undoTimer = setTimeout(() => (undo = null), 6000);
  }

  /** Moves `t` into column `c` at `index` (index among the column's other cards). */
  function place(t: Task, c: number, index: number) {
    const dest = columns[c].cards.filter((x) => x.id !== t.id);
    const before = dest[index - 1]?.rank;
    const after = dest[index]?.rank;
    if (t.status === columns[c].id && t.rank > (before ?? '') && (after === undefined || t.rank < after))
      return;
    const from = t.status;
    remember(
      t,
      from === columns[c].id ? `Moved ${work.key(t)}` : `Moved ${work.key(t)} to ${columns[c].name}`,
    );
    work.move(t.id, columns[c].id, before, after);
  }

  function down(e: PointerEvent, card: Task) {
    if (e.button !== 0) return;
    pressed = { card, x: e.clientX, y: e.clientY, el: e.currentTarget as HTMLElement };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }
  function begin(e: PointerEvent) {
    const { card, el } = pressed!;
    const r = el.getBoundingClientRect();
    rects = bodies.map((b) => b.getBoundingClientRect());
    mids = bodies.map((b) =>
      [...b.querySelectorAll<HTMLElement>('[data-id]')]
        .filter((c) => c.dataset.id !== card.id)
        .map((c) => {
          const cr = c.getBoundingClientRect();
          return cr.top + cr.height / 2;
        }),
    );
    drag = {
      card,
      x: e.clientX,
      y: e.clientY,
      dx: pressed!.x - r.left,
      dy: pressed!.y - r.top,
      width: r.width,
      target: null,
    };
  }
  function onMove(e: PointerEvent) {
    if (!drag) {
      if (!pressed || Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < 5) return;
      begin(e);
    }
    const d = drag!;
    d.x = e.clientX;
    d.y = e.clientY;
    const column = rects.findIndex((r) => e.clientX >= r.left && e.clientX <= r.right);
    if (column < 0) return void (d.target = null);
    const index = mids[column].filter((m) => m < e.clientY).length;
    if (d.target?.column !== column || d.target.index !== index) d.target = { column, index };
  }
  function onUp() {
    window.removeEventListener('pointermove', onMove);
    const d = drag,
      p = pressed;
    drag = null;
    pressed = null;
    if (!d) {
      if (p) workUi.peek = p.card.id;
      return;
    }
    if (d.target) place(d.card, d.target.column, d.target.index);
  }

  function keydown(e: KeyboardEvent, card: Task, c: number, i: number) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      workUi.peek = card.id;
    } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const next = c + (e.key === 'ArrowLeft' ? -1 : 1);
      if (next < 0 || next >= columns.length) return;
      place(card, next, Math.min(i, columns[next].cards.length));
      refocus(card.id);
    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const next = i + (e.key === 'ArrowUp' ? -1 : 1);
      if (next < 0 || next >= columns[c].cards.length) return;
      place(card, c, next);
      refocus(card.id);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') {
      e.preventDefault();
      const next = columns[c].cards[i + (e.key === 'ArrowUp' || e.key === 'k' ? -1 : 1)];
      if (next) refocus(next.id);
    }
  }
  function refocus(id: string) {
    // The card is a new element in its new column; focus it as soon as the DOM is updated.
    void tick().then(() => document.querySelector<HTMLElement>(`.work-board [data-id="${id}"]`)?.focus());
  }

  function add(status: string) {
    if (!draft.trim()) {
      adding = null;
      return;
    }
    work.createTask({ space, title: draft, status, room });
    draft = '';
  }
  function windowKey(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && undo) {
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      undo.run();
    }
  }
</script>

<svelte:window onkeydown={windowKey} />
<div class="work-board" class:dragging={drag !== null} role="region" aria-label="Board">
  {#each columns as col, c (col.id)}
    <section class="work-column" aria-label={col.name}>
      <h2>{col.name} <span class="count">{col.cards.length}</span></h2>
      <div class="work-cards" bind:this={bodies[c]}>
        {#each col.cards.filter((x) => x.id !== drag?.card.id) as card, i (card.id)}
          {@const who = work.person(card.assignee)}
          {@const comments = work.comments(card.id)}
          <div
            data-id={card.id}
            role="button"
            class="work-card"
            class:gap={drag?.target?.column === c && drag.target.index === i}
            class:peeked={workUi.peek === card.id}
            tabindex="0"
            aria-label={`${work.key(card)} ${card.title}`}
            animate:flip={{ duration: 160 }}
            onpointerdown={(e) => down(e, card)}
            onkeydown={(e) => keydown(e, card, c, i)}
          >
            <p>{card.title}</p>
            <footer>
              <span class="key">{work.key(card)}</span>
              {#if card.priority >= 2}<span class="prio" class:high={card.priority === 3}
                  >{priorities[card.priority]}</span
                >{/if}
              {#if card.source}<span class="tag" title="Created from a message"
                  ><Icon name="link" size={12} /></span
                >{/if}
              {#if comments}<span class="tag" title={`${comments} comments`}
                  ><Icon name="thread" size={12} />{comments}</span
                >{/if}
              {#if !room && card.room}<span class="tag">#{work.roomName(card.room)}</span>{/if}
              <span class="spacer"></span>
              {#if who}<Avatar name={who.name} color={who.color} size={20} />{/if}
            </footer>
          </div>
        {/each}
        {#if drag?.target?.column === c && drag.target.index >= col.cards.filter((x) => x.id !== drag?.card.id).length}
          <div class="slot"></div>
        {/if}
        {#if adding === col.id}
          <!-- svelte-ignore a11y_autofocus -->
          <input
            class="quick-add"
            aria-label={`New task in ${col.name}`}
            placeholder="What needs doing?"
            maxlength="200"
            autofocus
            bind:value={draft}
            onkeydown={(e) => {
              if (e.key === 'Enter') add(col.id);
              if (e.key === 'Escape') {
                adding = null;
                draft = '';
              }
            }}
            onblur={() => add(col.id)}
          />
        {:else}
          <button
            class="add-card"
            onclick={() => {
              adding = col.id;
              draft = '';
            }}><Icon name="plus" size={14} />Add task</button
          >
        {/if}
      </div>
    </section>
  {/each}
</div>
{#if drag}
  <article
    class="work-card ghost"
    style:width="{drag.width}px"
    style:transform="translate({drag.x - drag.dx}px, {drag.y - drag.dy}px) rotate(1.5deg)"
  >
    <p>{drag.card.title}</p>
  </article>
{/if}
{#if undo}<div class="toast work-undo" role="status">
    {undo.text}<button class="button small" onclick={() => undo?.run()}>Undo</button>
  </div>{/if}

<style>
  .work-board {
    flex: 1;
    min-width: 0;
    display: flex;
    gap: 12px;
    padding: 16px 20px;
    overflow-x: auto;
    align-items: flex-start;
  }
  .work-board.dragging {
    cursor: grabbing;
    user-select: none;
  }
  .work-column {
    flex: 0 0 264px;
    max-height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--raised);
    border-radius: 12px;
  }
  h2 {
    font-size: 13px;
    padding: 12px 14px 8px;
    display: flex;
    gap: 6px;
  }
  .count {
    color: var(--faint);
    font-weight: 500;
  }
  .work-cards {
    overflow-y: auto;
    padding: 0 8px 8px;
    min-height: 40px;
  }
  .work-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 9px 10px 8px;
    margin-bottom: 7px;
    cursor: grab;
    touch-action: none;
    transition: margin-top 0.12s ease-out;
  }
  .work-card:hover {
    border-color: var(--border-strong);
  }
  .work-card:focus-visible,
  .work-card.peeked {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
  .work-card p {
    font-size: 13.5px;
    line-height: 1.35;
  }
  footer {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 8px;
    font-size: 11.5px;
    color: var(--faint);
  }
  .key {
    font-family: var(--font-mono);
    font-size: 11px;
  }
  .prio {
    color: var(--warn);
  }
  .prio.high {
    color: var(--danger);
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .spacer {
    flex: 1;
  }
  .work-card.gap {
    margin-top: 56px;
  }
  .slot {
    height: 44px;
    margin-bottom: 7px;
    border-radius: 9px;
    border: 1.5px dashed var(--border-strong);
  }
  .ghost {
    position: fixed;
    top: 0;
    left: 0;
    z-index: 50;
    pointer-events: none;
    box-shadow: var(--shadow);
    will-change: transform;
  }
  .add-card {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 8px;
    border-radius: 8px;
    color: var(--muted);
    font-size: 13px;
  }
  .add-card:hover {
    background: var(--hover);
    color: var(--text);
  }
  .quick-add {
    width: 100%;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--accent);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 13.5px;
  }
  .work-undo {
    z-index: 60;
  }
</style>
