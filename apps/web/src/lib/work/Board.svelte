<script lang="ts">
  // A board: one live query per column (ColumnFeed), pointer drag with rects measured once per drag and
  // FLIP on every card that shifts, click to peek, keyboard moves, quick-add per column and undo.
  // Moves show at once: a local override holds the card's new place until its column's result agrees.
  import { tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import Avatar from '../components/Avatar.svelte';
  import Icon from '../components/Icon.svelte';
  import {
    api,
    errorMessage,
    useMutation,
    useQuery,
    type ColumnCards,
    type Priority,
    type TaskCard,
  } from '../data';
  import { between } from '../logic/rank';
  import BoardColumn from './BoardColumn.svelte';
  import ColumnFeed from './ColumnFeed.svelte';
  import TaskList from './TaskList.svelte';
  import ViewBar from './ViewBar.svelte';
  import LoadMore from './LoadMore.svelte';
  import { COLUMN_STEP, complete, nextLimit, slider } from './cards';
  import { defaultView, filtering, matches, overdue, shortDate, type ViewState } from './views';
  import { workIcons } from './icons';
  import { workNav, workUi } from './ui.svelte';

  let {
    id,
    embedded = false,
    rooms = [],
  }: {
    id: string;
    /** Rendered inside a page: compact, with a link to the full board. */
    embedded?: boolean;
    /** Rooms the board can be homed in (full view only). */
    rooms?: { _id: string; name: string }[];
  } = $props();

  const info = useQuery(api.boards.get, () => ({ board: id }));
  const board = $derived(info.data);
  const members = useQuery(api.spaces.members, () => (board ? { space: board.space } : 'skip'));
  // GitHub moves for this board; the control shows once the space has a connection.
  const gh = useQuery(api.github.boardSettings, () => (embedded ? 'skip' : { board: id }));
  const setGithub = useMutation(api.github.setBoard);
  function changeGithub(change: { auto?: boolean; review?: string | null; done?: string | null }) {
    const now = gh.data;
    if (!now) return;
    setGithub({
      board: id,
      auto: change.auto ?? now.auto,
      review: 'review' in change ? change.review : (now.review ?? null),
      done: 'done' in change ? change.done : (now.done ?? null),
    }).catch((err) => say(errorMessage(err)));
  }
  const moveTask = useMutation(api.tasks.moveTask),
    createTask = useMutation(api.tasks.create),
    updateBoard = useMutation(api.boards.update),
    setRoom = useMutation(api.boards.setRoom),
    addColumn = useMutation(api.boards.addColumn),
    updateColumn = useMutation(api.boards.updateColumn),
    removeColumn = useMutation(api.boards.removeColumn),
    moveMany = useMutation(api.tasks.moveMany),
    updateTask = useMutation(api.tasks.update),
    assign = useMutation(api.tasks.assign);

  // Raw: results are replaced whole, and tracking every field of a thousand cards costs more than it saves.
  let feeds = $state.raw<Record<string, ColumnCards | undefined>>({});
  /** Cards asked for per column; grows as the end of the column comes into view. */
  const limits = $state<Record<string, number>>({});
  const limitOf = (status: string) => limits[status] ?? COLUMN_STEP;
  function loadMore(status: string) {
    limits[status] = nextLimit(limitOf(status), feeds[status]);
  }
  const loaded = (of: (c: ColumnCards) => number) =>
    (board?.columns ?? []).reduce((n, { _id }) => n + (feeds[_id] ? of(feeds[_id]) : 0), 0);
  /** Card id → where the user just put it, until the server's columns show the same. */
  const moves = $state<Record<string, { status: string; rank: string }>>({});
  const byRank = (a: TaskCard, b: TaskCard) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
  const me = useQuery(api.profiles.me);
  /** The open view: a saved one (`viewId`) or "All tasks", possibly edited in the view bar. */
  let view = $state<ViewState>(defaultView()),
    viewId = $state<string | null>(null);
  const columns = $derived.by(() => {
    const all = new Map<string, TaskCard>();
    for (const c of board?.columns ?? [])
      for (const card of feeds[c._id]?.cards ?? []) {
        const o = moves[card._id];
        all.set(card._id, o ? { ...card, ...o } : card);
      }
    const by = new Map<string, TaskCard[]>((board?.columns ?? []).map((c) => [c._id, []]));
    const user = me.data?.user;
    for (const t of all.values()) if (embedded || matches(t, view, user)) by.get(t.status)?.push(t);
    return (board?.columns ?? []).map((c) => ({ ...c, cards: by.get(c._id)!.sort(byRank) }));
  });
  /** Card id → key, so a subtask can name its parent when that's on this board. */
  const keys = $derived(
    new Map(
      Object.values(feeds).flatMap((f) => (f?.cards ?? []).map((t): [string, string] => [t._id, t.key])),
    ),
  );
  const isClosed = (c?: { category: string }) => c?.category === 'done' || c?.category === 'canceled';
  /** Moving a blocked task on is allowed, but said out loud. */
  const stillBlocked = (t: TaskCard, to?: { category: string }) =>
    t.blockers && to?.category !== 'todo' && to?.category !== 'canceled'
      ? `, still waiting for ${t.blockers} open task${t.blockers === 1 ? '' : 's'}`
      : '';
  $effect(() => {
    for (const [card, o] of Object.entries(moves)) {
      const settled = Object.values(feeds).some((f) =>
        f?.cards.some((c) => c._id === card && c.status === o.status && c.rank === o.rank),
      );
      if (settled) delete moves[card];
    }
  });

  let root: HTMLElement | undefined = $state();
  let renaming = $state<string | null>(null),
    newColumn = $state<string | null>(null),
    iconMenu = $state(false);
  $effect(() => {
    if (!embedded) workUi.lastBoard = id;
  });
  const people = $derived(new Map(members.data?.map((m) => [m.user, m])));
  const person = (user?: string) => (user ? people.get(user) : undefined);

  type Drag = {
    card: TaskCard;
    x: number;
    y: number;
    dx: number;
    dy: number;
    width: number;
    target: { column: number; index: number } | null;
  };
  let boardRect = $state<DOMRectReadOnly>();
  let drag = $state<Drag | null>(null);
  let pressed: { card: TaskCard; x: number; y: number; el: HTMLElement; multi: boolean } | null = null;
  /** Multi-select: Shift/Ctrl/Cmd-click or `x` on a focused card; the toolbar acts on all of them at once. */
  const selected = new SvelteSet<string>();
  const picked = $derived(columns.flatMap((c) => c.cards).filter((t) => selected.has(t._id)));
  // Cards that left the board (archived, moved away) drop out of the selection.
  $effect(() => {
    if (picked.length !== selected.size) {
      const here = new Set(picked.map((t) => t._id));
      for (const id of [...selected]) if (!here.has(id)) selected.delete(id);
    }
  });
  function toggle(card: string) {
    if (selected.has(card)) selected.delete(card);
    else selected.add(card);
  }
  /** One call for the batch, one Undo that puts every card back as it was. */
  async function bulk(
    patch: { status?: string; priority?: Priority; assignee?: string; archived?: boolean },
    text: string,
  ) {
    const was = picked.map((t) => ({ ...t }));
    const tasks = was.map((t) => t._id);
    try {
      await moveMany({ tasks, ...patch });
    } catch (e) {
      return say(errorMessage(e));
    }
    selected.clear();
    say(text, () => {
      toast = null;
      const undo: Promise<unknown>[] = [];
      if (patch.archived) undo.push(moveMany({ tasks, archived: false }));
      if (patch.status) for (const t of was) if (t.status !== patch.status) putBack(t, t.status, t.rank);
      if (patch.priority)
        for (const t of was)
          if (t.priority !== patch.priority) undo.push(updateTask({ task: t._id, priority: t.priority }));
      if (patch.assignee)
        for (const t of was)
          if (!t.assignees.includes(patch.assignee))
            undo.push(assign({ task: t._id, user: patch.assignee, on: false }));
      Promise.all(undo).catch((e) => say(errorMessage(e)));
    });
  }
  const plural = (n: number) => `${n} task${n === 1 ? '' : 's'}`;
  let bodies: HTMLElement[] = $state([]);
  // Cards slide to their places whenever a column's cards change, or one is picked up or dropped.
  const slide = slider(160);
  const dragged = $derived(drag?.card._id);
  $effect.pre(() => {
    void columns;
    void dragged;
    untrack(() => slide.before(bodies));
  });
  $effect(() => {
    void columns;
    void dragged;
    slide.after();
  });
  let mids: number[][] = [];
  let rects: DOMRect[] = [];
  let adding = $state<string | null>(null),
    draft = $state('');
  let toast = $state<{ text: string; run?: () => void } | null>(null),
    toastTimer: ReturnType<typeof setTimeout>;

  function say(text: string, run?: () => void) {
    clearTimeout(toastTimer);
    toast = { text, run };
    toastTimer = setTimeout(() => (toast = null), 6000);
  }
  /** Sends a move; the card shows in its new place right away and snaps back if the server refuses. */
  /** Card id → its latest move; an older move's reply must not undo a newer one. Plain: never rendered. */
  const latest: Record<string, number> = {};
  let moveSeq = 0;
  function send(t: TaskCard, status: string, before?: string, after?: string) {
    const rank = between(before, after);
    if (!rank) return;
    const seq = (latest[t._id] = ++moveSeq);
    moves[t._id] = { status, rank };
    moveTask({ task: t._id, status, before, after })
      .then((r) => {
        // The server may pick another rank (a collision, or Done prepending); hold that one instead.
        if (latest[t._id] === seq && moves[t._id] && r !== rank) moves[t._id] = { status, rank: r };
        // Past the loaded part of a long column it never shows up to settle; don't hold it there for good.
        setTimeout(() => {
          if (latest[t._id] === seq) delete moves[t._id];
        }, 5000);
      })
      .catch((e) => {
        if (latest[t._id] === seq) delete moves[t._id];
        say(errorMessage(e));
      });
  }
  /** Back to where it was: between whatever now surrounds its old rank. */
  function putBack(t: TaskCard, status: string, rank: string) {
    const rest = columns.find((c) => c._id === status)?.cards.filter((x) => x._id !== t._id) ?? [];
    send(t, status, rest.filter((x) => x.rank < rank).at(-1)?.rank, rest.find((x) => x.rank > rank)?.rank);
    toast = null;
  }

  /** Moves `t` into column `c` at `index` (index among the column's other cards). */
  function place(t: TaskCard, c: number, index: number) {
    const dest = columns[c].cards.filter((x) => x._id !== t._id);
    const before = dest[index - 1]?.rank;
    const after = dest[index]?.rank;
    if (t.status === columns[c]._id && t.rank > (before ?? '') && (after === undefined || t.rank < after))
      return;
    const was = { status: t.status, rank: t.rank };
    say(
      t.status === columns[c]._id
        ? `Moved ${t.key}`
        : `Moved ${t.key} to ${columns[c].name}${stillBlocked(t, columns[c])}`,
      () => putBack(t, was.status, was.rank),
    );
    send(t, columns[c]._id, before, after);
  }

  function down(e: PointerEvent, card: TaskCard) {
    if (e.button !== 0) return;
    pressed = {
      card,
      x: e.clientX,
      y: e.clientY,
      el: e.currentTarget as HTMLElement,
      multi: e.shiftKey || e.ctrlKey || e.metaKey,
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }
  function begin(e: PointerEvent) {
    const { card, el } = pressed!;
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
      if (p?.multi) toggle(p.card._id);
      else if (p) workUi.peek = p.card._id;
      return;
    }
    if (d.target) place(d.card, d.target.column, d.target.index);
  }

  function keydown(e: KeyboardEvent, card: TaskCard, c: number, i: number) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      workUi.peek = card._id;
    } else if (e.key === 'x' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      toggle(card._id);
    } else if (e.key === 'Escape' && selected.size) {
      // Clear the selection first; the next Escape closes the peek as usual.
      e.stopPropagation();
      selected.clear();
    } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const next = c + (e.key === 'ArrowLeft' ? -1 : 1);
      if (next < 0 || next >= columns.length) return;
      place(card, next, Math.min(i, columns[next].cards.length));
      refocus(card._id);
    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const next = i + (e.key === 'ArrowUp' ? -1 : 1);
      if (next < 0 || next >= columns[c].cards.length) return;
      place(card, c, next);
      refocus(card._id);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') {
      e.preventDefault();
      const next = columns[c].cards[i + (e.key === 'ArrowUp' || e.key === 'k' ? -1 : 1)];
      if (next) refocus(next._id);
    }
  }
  function refocus(card: string) {
    // The card is a new element in its new column; focus it as soon as the DOM is updated.
    void tick().then(() => root?.querySelector<HTMLElement>(`[data-id="${card}"]`)?.focus());
  }

  function add(status: string) {
    const title = draft.trim();
    draft = '';
    if (!title) {
      adding = null;
      return;
    }
    createTask({ board: id, title, status }).catch((e) => say(errorMessage(e)));
  }
  function columnAdd() {
    const name = newColumn?.trim();
    newColumn = null;
    if (name) addColumn({ board: id, name }).catch((e) => say(errorMessage(e)));
  }
  const typing = (t: EventTarget | null) =>
    t instanceof HTMLInputElement ||
    t instanceof HTMLTextAreaElement ||
    t instanceof HTMLSelectElement ||
    (t instanceof HTMLElement && !!t.closest('[contenteditable="true"]'));
  function windowKey(e: KeyboardEvent) {
    // `C`: a new task in the board's intake column (or its first open one).
    if (
      e.key === 'c' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !embedded &&
      board?.canEdit &&
      view.layout === 'board' &&
      !typing(e.target) &&
      !document.querySelector('[role="dialog"]')
    ) {
      const col =
        columns.find((c) => c._id === board.intake) ??
        columns.find((c) => c.category === 'todo') ??
        columns[0];
      if (!col) return;
      e.preventDefault();
      adding = col._id;
      void tick().then(() => root?.querySelector<HTMLInputElement>('.quick-add')?.focus());
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && toast?.run) {
      const t = e.target;
      // Inside a page the editor owns Ctrl+Z.
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      if (t instanceof HTMLElement && t.closest('[contenteditable="true"]')) return;
      e.preventDefault();
      toast.run();
    }
  }
</script>

<svelte:window onkeydown={windowKey} />
{#each board?.columns ?? [] as col (col._id)}<ColumnFeed
    board={id}
    status={col._id}
    limit={limitOf(col._id)}
    onData={(data) => (feeds = { ...feeds, [col._id]: data })}
  />{/each}
{#if board}<div
    class="board-shell"
    class:embedded
    bind:this={root}
    role="region"
    aria-label={embedded ? `Board ${board.name}` : 'Board'}
  >
    <header class="board-head">
      {#if embedded}<button class="board-title-link" onclick={() => workNav.go({ kind: 'board', id })}
          ><span>{board.icon}</span><strong>{board.name}</strong><Icon name="upRight" size={13} /></button
        ><span class="muted">{loaded((f) => f.count)} tasks</span>
      {:else}<div class="icon-wrap">
          <button
            class="board-icon"
            aria-label="Change board icon"
            disabled={!board.canManage}
            onclick={() => (iconMenu = !iconMenu)}>{board.icon}</button
          >{#if iconMenu}<div class="icon-menu" role="group" aria-label="Board icons">
              {#each workIcons as icon}<button
                  onclick={() => {
                    void updateBoard({ board: id, icon });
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
          readonly={!board.canManage}
          {@attach (el) => {
            // A board made a moment ago starts with its name selected. Not `autofocus`: Svelte skips
            // that while the button that made the board still holds focus.
            if (workUi.freshBoard === id) {
              workUi.freshBoard = null;
              el.select();
            }
          }}
          onchange={(e) =>
            updateBoard({ board: id, name: e.currentTarget.value }).catch((err) => say(errorMessage(err)))}
          onkeydown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
        <label class="board-room"
          >Shows in <select
            aria-label="Home room"
            value={board.room ?? ''}
            disabled={!board.canManage}
            onchange={(e) =>
              setRoom({ board: id, room: e.currentTarget.value || null }).catch((err) =>
                say(errorMessage(err)),
              )}
            ><option value="">No room</option>{#each rooms as r}<option value={r._id}>#{r.name}</option
              >{/each}</select
          ></label
        >{#if gh.data?.connected}{@const g = gh.data}
          <details class="board-github">
            <summary><Icon name="github" size={14} />GitHub{g.auto ? '' : ': off'}</summary>
            <div class="board-github-menu" role="group" aria-label="GitHub moves">
              <label class="check"
                ><input
                  type="checkbox"
                  checked={g.auto}
                  disabled={!g.canManage}
                  onchange={(e) => changeGithub({ auto: e.currentTarget.checked })}
                />Move tasks as their pull requests open and merge</label
              >
              <label
                >When a pull request opens<select
                  value={g.review ?? ''}
                  disabled={!g.canManage || !g.auto}
                  onchange={(e) => changeGithub({ review: e.currentTarget.value || null })}
                  ><option value="">Don't move</option>{#each board.columns as col}<option value={col._id}
                      >{col.name}</option
                    >{/each}</select
                ></label
              >
              <label
                >When it merges<select
                  value={g.done ?? ''}
                  disabled={!g.canManage || !g.auto}
                  onchange={(e) => changeGithub({ done: e.currentTarget.value || null })}
                  ><option value="">Don't move</option>{#each board.columns as col}<option value={col._id}
                      >{col.name}</option
                    >{/each}</select
                ></label
              >
              <p class="muted">Tasks only move forward, never out of a closed column.</p>
            </div>
          </details>{/if}{/if}
    </header>
    {#if !embedded}<ViewBar {board} bind:view bind:viewId members={members.data ?? []} {say} />{/if}
    {#if !embedded && view.layout === 'list'}<TaskList
        {columns}
        group={view.group}
        members={members.data ?? []}
        {selected}
        canEdit={board.canEdit}
        setStatus={(t, status) => {
          const col = columns.find((c) => c._id === status);
          if (!col || t.status === status) return;
          say(`Moved ${t.key} to ${col.name}${stillBlocked(t, col)}`, () => putBack(t, t.status, t.rank));
          moveTask({ task: t._id, status }).catch((e) => say(errorMessage(e)));
        }}
        loaded={loaded((f) => f.cards.length)}
        total={loaded((f) => f.count)}
        complete={board.columns.every((c) => complete(feeds[c._id]))}
        more={() => board?.columns.forEach((c) => loadMore(c._id))}
      />{:else}
      <div
        bind:contentRect={boardRect}
        class="work-board"
        class:dragging={drag !== null}
        class:filtered={!embedded && filtering(view)}
      >
        {#each columns as col, c (col._id)}
          <BoardColumn
            boardId={id}
            columnId={col._id}
            name={col.name}
            available={boardRect?.width ?? 0}
            {embedded}
          >
            <h2 class="column-head">
              {#if renaming === col._id}<!-- svelte-ignore a11y_autofocus --><input
                  class="column-name"
                  aria-label="Column name"
                  value={col.name}
                  autofocus
                  onkeydown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    if (e.key === 'Escape') renaming = null;
                  }}
                  onblur={(e) => {
                    const name = e.currentTarget.value.trim();
                    if (renaming === col._id && name && name !== col.name)
                      updateColumn({ status: col._id, name }).catch((err) => say(errorMessage(err)));
                    renaming = null;
                  }}
                />{:else}<button
                  class="column-title"
                  title={board.canManage ? 'Rename column' : undefined}
                  ondblclick={() => board?.canManage && (renaming = col._id)}
                  onclick={() => !embedded && board?.canManage && (renaming = col._id)}>{col.name}</button
                >{/if}<span class="count">{feeds[col._id]?.count ?? col.cards.length}</span>
              {#if !embedded && board.canManage && !col.cards.length && columns.length > 1}<button
                  class="column-remove"
                  aria-label={`Remove column ${col.name}`}
                  onclick={() => removeColumn({ status: col._id }).catch((err) => say(errorMessage(err)))}
                  ><Icon name="close" size={13} /></button
                >{/if}
            </h2>
            <div class="work-cards" data-scroller bind:this={bodies[c]}>
              {#each col.cards.filter((x) => x._id !== dragged) as card, i (card._id)}
                <div
                  data-id={card._id}
                  role="button"
                  class="work-card"
                  class:gap={drag?.target?.column === c && drag.target.index === i}
                  class:peeked={workUi.peek === card._id}
                  class:selected={selected.has(card._id)}
                  tabindex="0"
                  aria-label={`${card.key} ${card.title}${selected.has(card._id) ? ', selected' : ''}`}
                  onpointerdown={(e) => down(e, card)}
                  onkeydown={(e) => keydown(e, card, c, i)}
                >
                  <p>{card.title}</p>
                  <footer>
                    <span class="key">{card.key}</span>
                    {#if card.parent && keys.has(card.parent)}<span class="key" title="Subtask"
                        >↳ {keys.get(card.parent)}</span
                      >{/if}
                    {#if card.blockers && !isClosed(col)}<span
                        class="badge blocked"
                        title={`Waiting for ${card.blockers} open task${card.blockers === 1 ? '' : 's'}`}
                        ><Icon name="blocked" size={12} />Blocked</span
                      >{/if}
                    {#if card.priority === 'high' || card.priority === 'urgent' || card.priority === 'medium'}<span
                        class="prio"
                        class:high={card.priority !== 'medium'}
                        >{card.priority[0].toUpperCase() + card.priority.slice(1)}</span
                      >{/if}
                    {#each card.labels.slice(0, 2) as label}<span class="tag">#{label}</span>{/each}
                    <span class="spacer"></span>
                    {#if card.due !== undefined && !isClosed(col)}<span
                        class="badge"
                        class:late={overdue(card.due, false)}
                        title={overdue(card.due, false) ? 'Overdue' : 'Due'}
                        ><Icon name="calendar" size={12} />{shortDate(card.due)}</span
                      >{/if}
                    {#if card.progress}<span
                        class="badge"
                        title={`${card.progress.done} of ${card.progress.total} subtasks done`}
                        ><Icon name="subtasks" size={12} />{card.progress.done}/{card.progress.total}</span
                      >{/if}
                    {#if card.github}{@const g = card.github}<span
                        class="gh {g.state}"
                        title={`${g.prs} pull request${g.prs === 1 ? '' : 's'}, ${g.state}${g.env ? `, in ${g.env}` : ''}`}
                        ><Icon
                          name={g.state === 'merged' ? 'merge' : 'pr'}
                          size={12}
                        />{#if g.env}{g.env}{/if}</span
                      >{/if}
                    {#if card.comments}<span class="comments" title={`${card.comments} comments`}
                        ><Icon name="thread" size={12} />{card.comments}</span
                      >{/if}
                    {#if card.assignees.length}<span class="people"
                        >{#each card.assignees.slice(0, 3) as user (user)}{@const who =
                            person(user)}{#if who}<Avatar
                              name={who.name}
                              color={who.color}
                              size={20}
                            />{/if}{/each}{#if card.assignees.length > 3}+{card.assignees.length -
                            3}{/if}</span
                      >{/if}
                  </footer>
                </div>
              {/each}
              {#if drag?.target?.column === c && drag.target.index >= col.cards.filter((x) => x._id !== drag?.card._id).length}
                <div class="slot"></div>
              {/if}
              {#if feeds[col._id] && feeds[col._id]!.count > feeds[col._id]!.cards.length}<LoadMore
                  step={feeds[col._id]!.cards.length}
                  more={() => loadMore(col._id)}
                  >{feeds[col._id]!.cards.length} of {feeds[col._id]!.count} loaded</LoadMore
                >{/if}
              {#if board.canEdit}{#if adding === col._id}
                  <!-- svelte-ignore a11y_autofocus -->
                  <input
                    class="quick-add"
                    aria-label={`New task in ${col.name}`}
                    placeholder="What needs doing?"
                    maxlength="200"
                    autofocus
                    bind:value={draft}
                    onkeydown={(e) => {
                      if (e.key === 'Enter') add(col._id);
                      if (e.key === 'Escape') {
                        adding = null;
                        draft = '';
                      }
                    }}
                    onblur={() => add(col._id)}
                  />
                {:else}
                  <button
                    class="add-card"
                    onclick={() => {
                      adding = col._id;
                      draft = '';
                    }}><Icon name="plus" size={14} />Add task</button
                  >
                {/if}{/if}
            </div>
          </BoardColumn>
        {/each}
        {#if !embedded && board.canManage}<div class="new-column">
            {#if newColumn !== null}<!-- svelte-ignore a11y_autofocus --><input
                aria-label="New column name"
                placeholder="Column name"
                maxlength="32"
                autofocus
                bind:value={newColumn}
                onkeydown={(e) => {
                  if (e.key === 'Enter') columnAdd();
                  if (e.key === 'Escape') newColumn = null;
                }}
                onblur={columnAdd}
              />{:else}<button class="add-card" onclick={() => (newColumn = '')}
                ><Icon name="plus" size={14} />Add column</button
              >{/if}
          </div>{/if}
      </div>{/if}
  </div>{:else if info.error}<div class="empty-state">
    <h2>This board isn't available</h2>
    <p>{errorMessage(info.error)}</p>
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
{#if picked.length && board}<div class="bulk-bar" role="toolbar" aria-label="Selected tasks">
    <strong>{picked.length} selected</strong>
    {#if board.canEdit}<select
        aria-label="Move selected to"
        value=""
        onchange={(e) => {
          const col = board.columns.find((c) => c._id === e.currentTarget.value);
          if (col) void bulk({ status: col._id }, `Moved ${plural(picked.length)} to ${col.name}`);
        }}
        ><option value="" disabled>Move to…</option>{#each board.columns as col}<option value={col._id}
            >{col.name}</option
          >{/each}</select
      ><select
        aria-label="Set priority of selected"
        value=""
        onchange={(e) => {
          const p = e.currentTarget.value as Priority;
          if (p) void bulk({ priority: p }, `Set ${plural(picked.length)} to ${p} priority`);
        }}
        ><option value="" disabled>Priority…</option
        >{#each ['urgent', 'high', 'medium', 'low', 'none'] as p}<option value={p}
            >{p[0].toUpperCase() + p.slice(1)}</option
          >{/each}</select
      ><select
        aria-label="Assign selected"
        value=""
        onchange={(e) => {
          const who = members.data?.find((m) => m.user === e.currentTarget.value);
          if (who)
            void bulk(
              { assignee: who.user },
              `Assigned ${who.name.split(' ')[0]} to ${plural(picked.length)}`,
            );
        }}
        ><option value="" disabled>Assign…</option>{#each members.data ?? [] as m}<option value={m.user}
            >{m.name}</option
          >{/each}</select
      ><button
        class="button small"
        onclick={() => void bulk({ archived: true }, `Archived ${plural(picked.length)}`)}>Archive</button
      >{/if}<button class="icon-button" aria-label="Clear selection" onclick={() => selected.clear()}
      ><Icon name="close" size={15} /></button
    >
  </div>{/if}
{#if toast}<div class="toast work-undo" role="status">
    {toast.text}{#if toast.run}<button class="button small" onclick={() => toast?.run?.()}>Undo</button>{/if}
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
  @media (max-width: 540px) {
    .board-head {
      flex-wrap: wrap;
      gap: 6px;
    }
    .board-name {
      flex-basis: calc(100% - 42px);
    }
    .board-room select {
      max-width: 40vw;
    }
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
  .board-github {
    position: relative;
    font-size: 13px;
    color: var(--faint);
  }
  .board-github summary {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    list-style: none;
    padding: 3px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .board-github summary::-webkit-details-marker {
    display: none;
  }
  .board-github-menu {
    position: absolute;
    z-index: 20;
    top: calc(100% + 6px);
    right: 0;
    width: 280px;
    display: grid;
    gap: 10px;
    padding: 12px;
    background: var(--raised);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: var(--shadow);
    color: var(--text);
  }
  .board-github-menu label {
    display: grid;
    gap: 4px;
  }
  .board-github-menu label.check {
    display: flex;
    gap: 8px;
    align-items: flex-start;
  }
  .board-github-menu select {
    font: inherit;
    padding: 3px 8px 3px 4px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: transparent;
    color: var(--text);
  }
  .board-github-menu p {
    margin: 0;
    font-size: 12px;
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
  .column-title {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-weight: 650;
    border-radius: 5px;
    padding: 0 3px;
    margin-left: -3px;
  }
  .column-title:hover {
    background: var(--hover);
  }
  .column-name {
    min-width: 0;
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
  :global(.work-column:hover) .column-remove {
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
  }
  /* Scoped tighter than a page's heading styles, so an embedded board looks the same as the full one. */
  .board-shell .column-head {
    font-size: 13px;
    line-height: 1.4;
    font-weight: 600;
    padding: 12px 38px 10px 14px;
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
    /* Off screen, a card costs no layout or paint; it keeps the height it last had. */
    content-visibility: auto;
    contain-intrinsic-size: auto 76px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 9px 10px 8px;
    margin-bottom: 7px;
    cursor: grab;
    touch-action: none;
    /* Always, not just while dragging: else the browser selects text under every move of a drag. */
    user-select: none;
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
    overflow-wrap: anywhere;
    font-size: 13.5px;
    line-height: 1.35;
    margin: 0;
  }
  footer {
    flex-wrap: wrap;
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
  .gh {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 11.5px;
    color: var(--live);
  }
  .gh.draft,
  .gh.closed {
    color: var(--faint);
  }
  .gh.merged {
    color: #8250df;
  }
  .comments,
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 11.5px;
    color: var(--faint);
    white-space: nowrap;
  }
  .badge.blocked {
    color: var(--warn);
  }
  .badge.late {
    color: var(--danger);
  }
  .people {
    display: inline-flex;
    align-items: center;
    gap: 2px;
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
  .work-card.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .bulk-bar {
    position: fixed;
    left: 50%;
    bottom: 72px;
    transform: translateX(-50%);
    z-index: 55;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px 8px 14px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--raised);
    box-shadow: var(--shadow, 0 8px 24px rgb(0 0 0 / 0.18));
    font-size: 13px;
  }
  .bulk-bar select {
    font-size: 13px;
  }
</style>
