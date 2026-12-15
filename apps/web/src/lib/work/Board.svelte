<script lang="ts">
  // W0 prototype board: pointer drag lifted from the spike (rects measured once per drag, FLIP on every
  // card that shifts), click to peek, keyboard moves, quick-add per column and an undo toast.
  import { tick, untrack } from 'svelte';
  import { flip } from 'svelte/animate';
  import Avatar from '../components/Avatar.svelte';
  import Icon from '../components/Icon.svelte';
  import { pageIcons, priorities, type Task, type Work } from './store.svelte';
  import { workNav, workUi } from './ui.svelte';

  let {
    work,
    id,
    embedded = false,
    rooms = [],
  }: {
    work: Work;
    id: string;
    /** Rendered inside a page: compact, with a link to the full board. */
    embedded?: boolean;
    /** Rooms the board can be homed in (full view only). */
    rooms?: { _id: string; name: string }[];
  } = $props();

  const board = $derived(work.board(id));
  const columns = $derived((board?.columns ?? []).map((c) => ({ ...c, cards: work.column(id, c.id) })));
  let root: HTMLElement | undefined = $state();
  let renaming = $state<string | null>(null),
    newColumn = $state<string | null>(null),
    iconMenu = $state(false);
  // svelte-ignore state_referenced_locally
  if (!embedded) work.lastBoard = id;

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
    void tick().then(() => root?.querySelector<HTMLElement>(`[data-id="${id}"]`)?.focus());
  }

  function add(status: string) {
    if (!draft.trim()) {
      adding = null;
      return;
    }
    work.createTask({ board: id, title: draft, status });
    draft = '';
  }
  function windowKey(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && undo) {
      const t = e.target;
      // Inside a page the editor owns Ctrl+Z.
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      if (t instanceof HTMLElement && t.closest('[contenteditable="true"]')) return;
      e.preventDefault();
      undo.run();
    }
  }
</script>

<svelte:window onkeydown={windowKey} />
{#if board}<div
    class="board-shell"
    class:embedded
    bind:this={root}
    role="region"
    aria-label={embedded ? `Board ${board.name || 'Untitled board'}` : 'Board'}
  >
    <header class="board-head">
      {#if embedded}<button class="board-title-link" onclick={() => workNav.go({ kind: 'board', id })}
          ><span>{board.icon}</span><strong>{board.name || 'Untitled board'}</strong><Icon
            name="upRight"
            size={13}
          /></button
        ><span class="muted">{columns.reduce((n, c) => n + c.cards.length, 0)} tasks</span>
      {:else}<div class="icon-wrap">
          <button class="board-icon" aria-label="Change board icon" onclick={() => (iconMenu = !iconMenu)}
            >{board.icon}</button
          >{#if iconMenu}<div class="icon-menu" role="group" aria-label="Board icons">
              {#each pageIcons as icon}<button
                  onclick={() => {
                    work.updateBoard(id, { icon });
                    iconMenu = false;
                  }}>{icon}</button
                >{/each}
            </div>{/if}
        </div>
        <input
          class="board-name"
          aria-label="Board name"
          placeholder="Untitled board"
          maxlength="60"
          value={board.name}
          {@attach (el) => {
            // A new board starts with its name. Not `autofocus`: Svelte skips that while the
            // button that made the board still holds focus.
            if (!untrack(() => work.board(id)?.name)) el.focus();
          }}
          oninput={(e) => work.updateBoard(id, { name: e.currentTarget.value })}
          onkeydown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
        <label class="board-room"
          >Shows in <select
            aria-label="Home room"
            value={board.room ?? ''}
            onchange={(e) => work.updateBoard(id, { room: e.currentTarget.value || undefined })}
            ><option value="">No room</option>{#each rooms as r}<option value={r._id}>#{r.name}</option
              >{/each}</select
          ></label
        >{/if}
    </header>
    <div class="work-board" class:dragging={drag !== null}>
      {#each columns as col, c (col.id)}
        <section class="work-column" aria-label={col.name}>
          <h2 class="column-head">
            {#if renaming === col.id}<!-- svelte-ignore a11y_autofocus --><input
                class="column-name"
                aria-label="Column name"
                value={col.name}
                autofocus
                onkeydown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') renaming = null;
                }}
                onblur={(e) => {
                  if (renaming === col.id) work.renameColumn(id, col.id, e.currentTarget.value);
                  renaming = null;
                }}
              />{:else}<button
                class="column-title"
                title="Rename column"
                ondblclick={() => (renaming = col.id)}
                onclick={() => !embedded && (renaming = col.id)}>{col.name}</button
              >{/if}<span class="count">{col.cards.length}</span>
            {#if !embedded && !col.cards.length && columns.length > 1}<button
                class="column-remove"
                aria-label={`Remove column ${col.name}`}
                onclick={() => work.removeColumn(id, col.id)}><Icon name="close" size={13} /></button
              >{/if}
          </h2>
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
      {#if !embedded}<div class="new-column">
          {#if newColumn !== null}<!-- svelte-ignore a11y_autofocus --><input
              aria-label="New column name"
              placeholder="Column name"
              maxlength="40"
              autofocus
              bind:value={newColumn}
              onkeydown={(e) => {
                if (e.key === 'Enter') {
                  work.addColumn(id, newColumn ?? '');
                  newColumn = null;
                }
                if (e.key === 'Escape') newColumn = null;
              }}
              onblur={() => {
                work.addColumn(id, newColumn ?? '');
                newColumn = null;
              }}
            />{:else}<button class="add-card" onclick={() => (newColumn = '')}
              ><Icon name="plus" size={14} />Add column</button
            >{/if}
        </div>{/if}
    </div>
  </div>{/if}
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
  .board-shell {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .board-shell.embedded {
    flex: none;
    margin: 10px 0;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--page);
    max-height: 460px;
    font-size: 14px;
    line-height: 1.4;
    white-space: normal;
  }
  .board-head {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 20px 2px;
  }
  .embedded .board-head {
    padding: 10px 14px 0;
  }
  .board-title-link {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 2px 6px;
    margin-left: -6px;
    border-radius: 6px;
  }
  .board-title-link:hover {
    background: var(--hover);
  }
  .board-head .muted {
    font-size: 12.5px;
  }
  .icon-wrap {
    position: relative;
  }
  .board-icon {
    font-size: 22px;
    width: 36px;
    height: 36px;
    border-radius: 8px;
  }
  .board-icon:hover {
    background: var(--hover);
  }
  .icon-menu {
    position: absolute;
    z-index: 30;
    top: 40px;
    left: 0;
    display: grid;
    grid-template-columns: repeat(8, 32px);
    gap: 2px;
    padding: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: var(--shadow);
  }
  .icon-menu button {
    height: 32px;
    border-radius: 6px;
    font-size: 18px;
  }
  .icon-menu button:hover {
    background: var(--hover);
  }
  .board-name {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 22px;
    font-weight: 700;
    outline: none;
  }
  .board-room {
    font-size: 13px;
    color: var(--faint);
  }
  .board-room select {
    font: inherit;
    color: var(--text);
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 3px 4px;
  }
  .work-board {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 12px;
    padding: 12px 20px 16px;
    overflow-x: auto;
    align-items: flex-start;
  }
  .embedded .work-board {
    padding: 10px 14px 14px;
    gap: 10px;
  }
  .embedded .work-column {
    flex-basis: 230px;
    max-height: 380px;
  }
  .column-title {
    font-weight: 650;
    border-radius: 5px;
    padding: 0 3px;
    margin-left: -3px;
  }
  .column-title:hover {
    background: var(--hover);
  }
  .column-name {
    width: 140px;
    font: inherit;
    font-weight: 650;
    border: 1px solid var(--accent);
    border-radius: 5px;
    padding: 0 4px;
    background: var(--surface);
    color: var(--text);
  }
  .column-remove {
    margin-left: auto;
    color: var(--faint);
    opacity: 0;
  }
  .work-column:hover .column-remove {
    opacity: 1;
  }
  .new-column {
    flex: 0 0 200px;
  }
  .new-column input {
    width: 100%;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--accent);
    background: var(--surface);
    color: var(--text);
    font: inherit;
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
  /* Scoped tighter than a page's heading styles, so an embedded board looks the same as the full one. */
  .board-shell .column-head {
    font-size: 13px;
    line-height: 1.4;
    font-weight: 600;
    padding: 12px 14px 8px;
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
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
    margin: 0;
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
