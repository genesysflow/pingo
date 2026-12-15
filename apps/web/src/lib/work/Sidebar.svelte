<script lang="ts">
  // Work sidebar sections: My work, the space's boards (API), and the Docs page tree (W0 prototype, demo only).
  // It also answers "Create task" on messages, since it already holds the space's boards.
  import { SvelteSet } from 'svelte/reactivity';
  import Icon from '../components/Icon.svelte';
  import { api, errorMessage, useMutation, useQuery, type MessageView } from '../data';
  import type { Work } from './store.svelte';
  import { workNav, workUi, type WorkView } from './ui.svelte';

  let {
    docs,
    space,
    view,
    go,
    notice,
  }: {
    /** The docs prototype store (demo mode); null hides Docs. */
    docs: Work | null;
    space: string;
    view: WorkView | null;
    go: (v: WorkView) => void;
    notice: (text: string) => void;
  } = $props();
  const boards = useQuery(api.boards.list, () => (space ? { space } : 'skip'));
  const createBoard = useMutation(api.boards.create),
    createTask = useMutation(api.tasks.create);
  const open = new SvelteSet<string>();
  // Keep the open page visible: expand its ancestors.
  $effect(() => {
    if (view?.kind !== 'page' || !docs) return;
    for (const p of docs.trail(view.id).slice(0, -1)) open.add(p.id);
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
  $effect(() => {
    workNav.createFromMessage = createFromMessage;
    workNav.createTask = createInRoom;
  });
</script>

<div class="section-label"><span>Work</span></div>
<nav class="room-list" aria-label="Work">
  <button
    class="room-link"
    class:active={view?.kind === 'mywork'}
    aria-current={view?.kind === 'mywork' ? 'page' : undefined}
    onclick={() => go({ kind: 'mywork' })}
    ><span class="tree-icon"><Icon name="task" size={15} /></span><span class="conversation-name"
      >My work</span
    ></button
  >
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
{#if docs}{@const work = docs}
  <div class="section-label">
    <span>Docs</span><button
      aria-label="New page"
      title="New page"
      onclick={() => go({ kind: 'page', id: work.createPage({ space }).id })}
      ><Icon name="plus" size={14} /></button
    >
  </div>
  <nav class="room-list doc-tree" aria-label="Docs">
    {@render tree(work, undefined, 0)}
  </nav>{/if}

{#snippet tree(work: Work, parent: string | undefined, depth: number)}
  {#each work.children(space, parent) as p (p.id)}
    {@const kids = work.children(space, p.id).length}
    {@const title = p.title || 'Untitled'}
    <div class="tree-row" style:--depth={depth}>
      <button
        class="room-link"
        class:active={currentPage === p.id}
        aria-current={currentPage === p.id ? 'page' : undefined}
        aria-label={title}
        onclick={() => go({ kind: 'page', id: p.id })}
        ><span class="tree-icon">{p.icon ?? '📄'}</span><span class="conversation-name">{title}</span></button
      >{#if kids}<button
          class="tree-toggle"
          aria-label={`${open.has(p.id) ? 'Collapse' : 'Expand'} ${title}`}
          aria-expanded={open.has(p.id)}
          onclick={() => (open.has(p.id) ? open.delete(p.id) : open.add(p.id))}
          ><Icon name={open.has(p.id) ? 'down' : 'right'} size={13} /></button
        >{/if}<button
        class="tree-add"
        aria-label={`Add a page inside ${title}`}
        title="Add a page inside"
        onclick={() => {
          open.add(p.id);
          go({ kind: 'page', id: work.createSubpage(p.id).id });
        }}><Icon name="plus" size={13} /></button
      >
    </div>
    {#if kids && open.has(p.id)}{@render tree(work, p.id, depth + 1)}{/if}
  {/each}
{/snippet}

<style>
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
