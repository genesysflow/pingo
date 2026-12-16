<script lang="ts">
  // Work sidebar sections: My work, the space's boards and the Docs page tree. It also answers "Create task"
  // on messages and "Meeting notes" in calls, since it already holds the space's boards and pages.
  import { SvelteSet } from 'svelte/reactivity';
  import Icon from '../components/Icon.svelte';
  import { api, errorMessage, useMutation, useQuery, type MessageView, type PageSummary } from '../data';
  import { pageWork } from './pages';
  import { workNav, workUi, type WorkView } from './ui.svelte';

  let {
    space,
    view,
    go,
    notice,
  }: {
    space: string;
    view: WorkView | null;
    go: (v: WorkView) => void;
    notice: (text: string) => void;
  } = $props();
  const boards = useQuery(api.boards.list, () => (space ? { space } : 'skip'));
  const pages = useQuery(api.pages.tree, () => (space ? { space } : 'skip'));
  const rooms = useQuery(api.rooms.list, () => (space ? { space } : 'skip'));
  const me = useQuery(api.profiles.me);
  // The My work badge: my open tasks in this space, in the accent colour when any is overdue. Same query as the
  // My work view, so opening it costs nothing more.
  const mine = useQuery(api.tasks.mine, () => ({}));
  const myOpen = $derived((mine.data ?? []).filter((t) => t.space === space));
  const overdue = $derived.by(() => {
    const today = new Date().setHours(0, 0, 0, 0);
    return myOpen.filter((t) => t.due !== undefined && t.due < today).length;
  });
  const myWorkLabel = $derived(
    myOpen.length
      ? `${myOpen.length} open task${myOpen.length === 1 ? '' : 's'}${overdue ? `, ${overdue} overdue` : ''}`
      : '',
  );
  const createBoard = useMutation(api.boards.create),
    createTask = useMutation(api.tasks.create),
    createPage = useMutation(api.pages.create),
    openNotes = useMutation(api.pages.meetingNotes);
  const byId = $derived(new Map((pages.data ?? []).map((p) => [p._id, p])));
  const childrenOf = $derived.by(() => {
    const out = new Map<string, PageSummary[]>();
    for (const p of pages.data ?? []) {
      // A page whose parent isn't readable here shows at the top level rather than vanishing.
      const key = p.parent && byId.has(p.parent) ? p.parent : '';
      out.set(key, [...(out.get(key) ?? []), p]);
    }
    for (const list of out.values()) list.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    return out;
  });
  const open = new SvelteSet<string>();
  // Keep the open page visible: expand its ancestors.
  $effect(() => {
    if (view?.kind !== 'page') return;
    for (let p = byId.get(view.id)?.parent, n = 0; p && n < 32; p = byId.get(p)?.parent, n++) open.add(p);
  });
  const currentBoard = $derived(view?.kind === 'board' && !view.room ? view.id : undefined);
  const currentPage = $derived(view?.kind === 'page' ? view.id : undefined);

  async function newBoard() {
    try {
      const id = await createBoard({ space, name: 'Untitled board' });
      workUi.freshBoard = id;
      go({ kind: 'board', id });
    } catch (e) {
      notice(errorMessage(e));
    }
  }
  // The importer (zip reader, converters, the page schema) loads only when asked for.
  let importer = $state<Promise<typeof import('./outline/OutlineImport.svelte')> | null>(null);
  function openImport() {
    importer = import('./outline/OutlineImport.svelte');
    importer.catch((e) => {
      importer = null;
      notice(errorMessage(e));
    });
  }
  async function newPage(parent?: string) {
    try {
      const id = await createPage({ space, parent, title: '' });
      if (parent) {
        open.add(parent);
        pageWork.link(parent, id);
      }
      go({ kind: 'page', id });
    } catch (e) {
      notice(errorMessage(e));
    }
  }
  /** The room's board, else the board last open, else the first; a space with none gets one. */
  async function boardFor(room: string) {
    // Choosing before the list arrives would make a spurious "Tasks" board in a space that has boards.
    if (!boards.data) throw new Error('Boards are still loading. Try again in a moment.');
    const list = boards.data;
    return (
      list.find((b) => b.room === room)?._id ??
      list.find((b) => b._id === workUi.lastBoard)?._id ??
      list[0]?._id ??
      (await createBoard({ space, name: 'Tasks', icon: '✅' }))
    );
  }
  async function createFromMessage(m: MessageView) {
    const board = await boardFor(m.room);
    const line = m.body.split('\n').find((l) => l.trim()) ?? '';
    // The first sentence makes a better title than the whole message; it stays editable in the peek.
    const title =
      line
        .replace(/[*_`>#]/g, '')
        .trim()
        .split(/(?<=[.!?])\s/)[0]
        .slice(0, 200) || 'Follow up';
    const made = await createTask({ board, title, sourceMessage: m._id });
    workUi.freshTask = made.id;
    workUi.peek = made.id;
  }
  async function createInRoom(room: string, title: string) {
    return createTask({ board: await boardFor(room), title: title.slice(0, 200) });
  }
  /** Today's notes for a call: one page per room per day, homed in the room, with who's in the call. */
  /** Today's notes for a call: the server keeps one page per room per day (the caller's day). Only the
   *  caller who created it fills in the template, with who's in the call. A call outside this space's rooms
   *  (a DM) gets a page of its own. */
  async function meetingNotes(roomId: string) {
    try {
      const room = rooms.data?.find((r) => r._id === roomId);
      const now = new Date();
      const title = `Meeting notes · ${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map((n) => String(n).padStart(2, '0'))
        .join('-');
      const made = room
        ? await openNotes({ room: roomId, date, title })
        : { page: await createPage({ space, title, icon: '📝' }), created: true };
      if (made.created) {
        const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
        const attendees = [...new Set([me.data?.name ?? 'Me', ...(room?.voice ?? []).map((p) => p.name)])];
        pageWork.seed(
          made.page,
          `<p><strong>Attendees:</strong> ${attendees.map(esc).join(', ')}</p>` +
            '<h2>Agenda</h2><ul><li><p></p></li></ul><h2>Notes</h2><p></p><h2>Action items</h2>' +
            '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p></p></li></ul>',
        );
      }
      go({ kind: 'page', id: made.page });
    } catch (e) {
      notice(errorMessage(e));
    }
  }
  $effect(() => {
    workNav.createFromMessage = createFromMessage;
    workNav.createTask = createInRoom;
    workNav.meetingNotes = meetingNotes;
  });
</script>

<div class="section-label"><span>Work</span></div>
<nav class="room-list" aria-label="Work">
  <button
    class="room-link"
    class:active={view?.kind === 'mywork'}
    aria-current={view?.kind === 'mywork' ? 'page' : undefined}
    onclick={() => go({ kind: 'mywork' })}
    aria-describedby={myOpen.length ? 'my-work-count' : undefined}
    ><span class="tree-icon"><Icon name="task" size={15} /></span><span class="conversation-name"
      >My work</span
    >{#if myOpen.length}<span
        class="count my-work-count"
        class:accent={overdue > 0}
        title={myWorkLabel}
        aria-hidden="true">{myOpen.length >= 100 ? '99+' : myOpen.length}</span
      >{/if}</button
  >{#if myOpen.length}<span class="sr-only" id="my-work-count">{myWorkLabel}</span>{/if}
</nav>
<div class="section-label">
  <span>Boards</span><button aria-label="New board" title="New board" onclick={newBoard}
    ><Icon name="plus" size={14} /></button
  >
</div>
<nav class="room-list" aria-label="Boards">
  {#each boards.data ?? [] as b (b._id)}<button
      class="room-link"
      class:active={currentBoard === b._id}
      aria-current={currentBoard === b._id ? 'page' : undefined}
      onclick={() => go({ kind: 'board', id: b._id })}
      ><span class="tree-icon">{b.icon}</span><span class="conversation-name"
        >{b.name || 'Untitled board'}</span
      ></button
    >{/each}
</nav>
<div class="section-label">
  <span>Docs</span><span class="section-actions"
    ><button aria-label="Import from Outline" title="Import from Outline" onclick={openImport}
      ><Icon name="upload" size={14} /></button
    ><button aria-label="New page" title="New page" onclick={() => newPage()}
      ><Icon name="plus" size={14} /></button
    ></span
  >
</div>
{#if importer}{#await importer then I}<I.default
      {space}
      close={() => (importer = null)}
      opened={(id: string) => {
        open.add(id);
        go({ kind: 'page', id });
      }}
    />{/await}{/if}
<nav class="room-list doc-tree" aria-label="Docs">
  {@render tree('', 0)}
</nav>

{#snippet tree(parent: string, depth: number)}
  {#each childrenOf.get(parent) ?? [] as p (p._id)}
    {@const kids = childrenOf.get(p._id)?.length ?? 0}
    {@const title = p.title || 'Untitled'}
    <div class="tree-row" style:--depth={depth}>
      <button
        class="room-link"
        class:active={currentPage === p._id}
        aria-current={currentPage === p._id ? 'page' : undefined}
        aria-label={title}
        onclick={() => go({ kind: 'page', id: p._id })}
        ><span class="tree-icon">{p.icon ?? '📄'}</span><span class="conversation-name">{title}</span></button
      >{#if kids}<button
          class="tree-toggle"
          aria-label={`${open.has(p._id) ? 'Collapse' : 'Expand'} ${title}`}
          aria-expanded={open.has(p._id)}
          onclick={() => (open.has(p._id) ? open.delete(p._id) : open.add(p._id))}
          ><Icon name={open.has(p._id) ? 'down' : 'right'} size={13} /></button
        >{/if}<button
        class="tree-add"
        aria-label={`Add a page inside ${title}`}
        title="Add a page inside"
        onclick={() => newPage(p._id)}><Icon name="plus" size={13} /></button
      >
    </div>
    {#if kids && open.has(p._id)}{@render tree(p._id, depth + 1)}{/if}
  {/each}
{/snippet}

<style>
  .section-actions {
    display: flex;
    gap: 2px;
  }
  .my-work-count {
    margin-left: auto;
    flex-shrink: 0;
  }
  .tree-icon {
    width: 16px;
    text-align: center;
    font-size: 14px;
    flex-shrink: 0;
  }
  .tree-row {
    position: relative;
    padding-left: calc(var(--depth) * 14px);
  }
  .tree-row :global(.room-link) {
    padding-right: 48px;
  }
  .tree-toggle,
  .tree-add {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    border-radius: 5px;
    color: var(--faint);
  }
  .tree-toggle {
    right: 26px;
  }
  .tree-add {
    right: 4px;
    opacity: 0;
  }
  .tree-row:hover .tree-add,
  .tree-add:focus-visible {
    opacity: 1;
  }
  .tree-toggle:hover,
  .tree-add:hover {
    background: var(--hover);
    color: var(--text);
  }
</style>
