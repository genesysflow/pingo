<script lang="ts">
  // W0 spike board: five live columns (or one live board query), pointer drag, optimistic moves, FLIP.
  import { RxFerrixClient } from '@rxferrix/client';
  import { setupRxFerrix, useMutation, useQuery } from '@rxferrix/svelte';
  import { flip } from 'svelte/animate';
  import { boardApi, COLUMNS, NAMES, type Card, type Column } from './board-api';
  import { between } from '../lib/logic/rank';

  let {
    server,
    token,
    space,
    mode,
  }: { server: string; token: string; space: string; mode: 'columns' | 'board' } = $props();

  // svelte-ignore state_referenced_locally
  const client = new RxFerrixClient(server, { unsavedChangesWarning: false });
  client.setAuth(async () => token);
  setupRxFerrix(client);

  // `mode` is fixed for the page's lifetime, so choosing hooks at init is safe.
  // svelte-ignore state_referenced_locally
  const columnQueries =
    mode === 'columns'
      ? Array.from({ length: COLUMNS }, (_, status) => useQuery(boardApi.column, () => ({ space, status })))
      : [];
  // svelte-ignore state_referenced_locally
  const boardQuery = mode === 'board' ? useQuery(boardApi.board, () => ({ space })) : undefined;
  const columns: (Column | undefined)[] = $derived(
    mode === 'columns' ? columnQueries.map((q) => q.data) : (boardQuery?.data ?? []),
  );

  /** Moves a card inside a set of columns, as the server will (rank order). */
  function moved(cols: Column[], task: string, status: number, rank: string): Column[] {
    let card: Card | undefined;
    const out = cols.map((c) => {
      const i = c.cards.findIndex((x) => x._id === task);
      if (i < 0) return c;
      card = c.cards[i];
      return { ...c, cards: c.cards.filter((_, j) => j !== i), count: c.count - 1 };
    });
    if (!card) return cols;
    return out.map((c) => {
      if (c.status !== status) return c;
      const next = { ...card!, status, rank };
      const cards = [...c.cards, next].sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
      return { ...c, cards, count: c.count + 1 };
    });
  }

  const move = useMutation(boardApi.move).withOptimisticUpdate((store, args) => {
    const rank = between(args.before, args.after);
    if (!rank) return;
    if (mode === 'board') {
      const current = store.getQuery(boardApi.board, { space });
      if (current) store.setQuery(boardApi.board, { space }, moved(current, args.task, args.status, rank));
      return;
    }
    const current: Column[] = [];
    for (let status = 0; status < COLUMNS; status++) {
      const c = store.getQuery(boardApi.column, { space, status });
      if (c) current.push(c);
    }
    const next = moved(current, args.task, args.status, rank);
    for (const c of next) {
      const before = current.find((x) => x.status === c.status);
      if (before !== c) store.setQuery(boardApi.column, { space, status: c.status }, c);
    }
  });

  type Drag = {
    card: Card;
    x: number;
    y: number;
    dx: number;
    dy: number;
    width: number;
    target: { status: number; index: number } | null;
  };
  let drag = $state<Drag | null>(null);
  let bodies: HTMLElement[] = $state([]);
  // Card midpoints per column, measured once when the drag starts (no layout reads while moving).
  let mids: number[][] = [];
  let rects: DOMRect[] = [];

  function start(e: PointerEvent, card: Card) {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    rects = bodies.map((b) => b.getBoundingClientRect());
    mids = bodies.map((b) =>
      [...b.querySelectorAll<HTMLElement>('[data-id]')]
        .filter((c) => c.dataset.id !== card._id)
        .map((c) => {
          const cr = c.getBoundingClientRect();
          return cr.top + cr.height / 2;
        }),
    );
    drag = {
      card,
      x: e.clientX,
      y: e.clientY,
      dx: e.clientX - r.left,
      dy: e.clientY - r.top,
      width: r.width,
      target: null,
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    e.preventDefault();
  }

  function onMove(e: PointerEvent) {
    if (!drag) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    const status = rects.findIndex((r) => e.clientX >= r.left && e.clientX <= r.right);
    if (status < 0) return void (drag.target = null);
    const index = mids[status].filter((m) => m < e.clientY).length;
    if (drag.target?.status !== status || drag.target.index !== index) drag.target = { status, index };
  }

  function onUp() {
    window.removeEventListener('pointermove', onMove);
    const d = drag;
    drag = null;
    if (!d?.target) return;
    const dest = (columns[d.target.status]?.cards ?? []).filter((c) => c._id !== d.card._id);
    const before = dest[d.target.index - 1]?.rank;
    const after = dest[d.target.index]?.rank;
    if (
      d.card.status === d.target.status &&
      d.card.rank > (before ?? '') &&
      (after === undefined || d.card.rank < after)
    )
      return;
    void move({ task: d.card._id, status: d.target.status, before, after }).catch((err) =>
      console.warn('move failed', err),
    );
  }

  // Instrumentation for the Playwright spike.
  const w = window as unknown as Record<string, unknown> & { __frames: number[] };
  w.__frames = [];
  w.__measuring = false;
  let last = 0;
  const loop = (t: number) => {
    if (w.__measuring) {
      if (last) w.__frames.push(t - last);
      last = t;
    } else last = 0;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  $effect(() => {
    if (columns.length === COLUMNS && columns.every((c) => c) && w.__readyAt === undefined)
      w.__readyAt = performance.now();
  });
  w.boardState = () => columns.map((c) => c?.cards.map((x) => x._id) ?? []);

  const priority = ['', 'low', 'med', 'high'];
</script>

<main class:dragging={drag !== null}>
  {#each Array.from({ length: COLUMNS }, (_, i) => i) as status (status)}
    {@const col = columns[status]}
    <section data-status={status}>
      <h2>{NAMES[status]} <span>{col?.count ?? '…'}</span></h2>
      <div class="cards" bind:this={bodies[status]}>
        {#each (col?.cards ?? []).filter((c) => c._id !== drag?.card._id) as card, i (card._id)}
          <article
            data-id={card._id}
            class:gap={drag?.target?.status === status && drag.target.index === i}
            animate:flip={{ duration: 150 }}
            onpointerdown={(e) => start(e, card)}
          >
            <p>{card.title}</p>
            {#if card.priority}<small class={priority[card.priority]}>{priority[card.priority]}</small>{/if}
          </article>
        {/each}
        {#if drag?.target?.status === status && drag.target.index >= (col?.cards.filter((c) => c._id !== drag?.card._id).length ?? 0)}
          <div class="slot"></div>
        {/if}
      </div>
    </section>
  {/each}
</main>
{#if drag}
  <article
    class="ghost"
    style:width="{drag.width}px"
    style:transform="translate({drag.x - drag.dx}px, {drag.y - drag.dy}px) rotate(2deg)"
  >
    <p>{drag.card.title}</p>
  </article>
{/if}

<style>
  :global(body) {
    margin: 0;
    font:
      13px/1.4 system-ui,
      sans-serif;
    background: #f4f4f6;
  }
  main {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 10px;
    padding: 12px;
    height: 100vh;
    box-sizing: border-box;
  }
  main.dragging {
    cursor: grabbing;
    user-select: none;
  }
  section {
    background: #e9e9ee;
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  h2 {
    font-size: 13px;
    margin: 0;
    padding: 8px 10px;
  }
  h2 span {
    color: #888;
    font-weight: normal;
  }
  .cards {
    overflow-y: auto;
    padding: 0 8px 8px;
    flex: 1;
  }
  article {
    background: #fff;
    border-radius: 6px;
    padding: 6px 8px;
    margin-bottom: 6px;
    box-shadow: 0 1px 1px #0001;
    cursor: grab;
    touch-action: none;
  }
  article p {
    margin: 0;
  }
  article.gap {
    margin-top: 46px;
  }
  .slot {
    height: 34px;
    margin-bottom: 6px;
    border-radius: 6px;
    background: #d4d4dc;
  }
  .ghost {
    position: fixed;
    top: 0;
    left: 0;
    pointer-events: none;
    box-shadow: 0 8px 20px #0003;
    will-change: transform;
  }
  small {
    font-size: 11px;
    color: #666;
  }
  small.high {
    color: #c2410c;
  }
</style>
