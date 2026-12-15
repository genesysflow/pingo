<script lang="ts">
  // The main area for work: a board (on its own or in a room's Board tab), My work, and (demo only, W0
  // prototype) a room's Docs tab and a page.
  import Icon from '../components/Icon.svelte';
  import { api, errorMessage, useMutation, useQuery } from '../data';
  import Board from './Board.svelte';
  import MyWork from './MyWork.svelte';
  import type { Work } from './store.svelte';
  import { workNav, workUi, type WorkView } from './ui.svelte';

  let {
    docs,
    space,
    view,
    rooms,
  }: { docs: Work | null; space: string; view: WorkView; rooms: { _id: string; name: string }[] } = $props();
  // The docs prototype (editor, seed pages) stays out of the work chunk: demo mode loads it on demand.
  const pageView = $derived(docs ? import('./PageView.svelte') : null);
  const boards = useQuery(api.boards.list, () => (space ? { space } : 'skip'));
  const createBoard = useMutation(api.boards.create);
  const roomBoards = $derived(
    view.kind === 'board' && view.room ? (boards.data ?? []).filter((b) => b.room === view.room) : [],
  );
  const boardId = $derived(view.kind === 'board' ? (view.id ?? roomBoards[0]?._id) : undefined);
  const roomName = (id?: string) => rooms.find((r) => r._id === id)?.name ?? 'room';
  let error = $state('');
  const roomPages = $derived(
    view.kind === 'docs' && docs
      ? docs.pages
          .filter(
            (p) => p.space === space && p.room === view.room && docs.page(p.parent ?? '')?.room !== view.room,
          )
          .sort((a, b) => b.createdAt - a.createdAt)
      : [],
  );
  function newPage(room?: string) {
    if (!docs) return;
    const p = docs.createPage({ space, room });
    workNav.go({ kind: 'page', id: p.id });
  }
  async function newBoard(room?: string) {
    error = '';
    try {
      const id = await createBoard({ space, name: room ? roomName(room) : 'Untitled board', room });
      workUi.freshBoard = id;
      workNav.go(room ? { kind: 'board', room, id } : { kind: 'board', id });
    } catch (e) {
      error = errorMessage(e);
    }
  }
</script>

{#if view.kind === 'board'}<div class="board-view">
    {#if view.room && roomBoards.length}<div
        class="board-switcher"
        role="tablist"
        aria-label="Boards in this room"
      >
        {#each roomBoards as b (b._id)}<button
            role="tab"
            aria-selected={b._id === boardId}
            onclick={() => workNav.go({ kind: 'board', room: view.room, id: b._id })}
            >{b.icon} {b.name || 'Untitled board'}</button
          >{/each}<button
          class="new"
          aria-label={`New board in #${roomName(view.room)}`}
          onclick={() => newBoard(view.room)}><Icon name="plus" size={13} />New board</button
        >
      </div>{/if}
    {#if boardId}{#key boardId}<Board id={boardId} {rooms} />{/key}
    {:else if boards.data}<div class="empty-state">
        <h2>No board here yet</h2>
        <p>Boards keep this room's work in one place, next to the conversation.</p>
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        <button class="button primary" onclick={() => newBoard(view.room)}>Create a board</button>
      </div>{/if}
  </div>
{:else if view.kind === 'mywork'}<MyWork {space} />
{:else if !docs}<div class="empty-state">
    <h2>Docs are coming</h2>
    <p>Pages aren't available on this server yet.</p>
  </div>
{:else if view.kind === 'docs'}{@const work = docs}
  <div class="docs-list">
    <div class="docs-head">
      <h2>Pages in #{work.roomName(view.room)}</h2>
      <button class="button primary small" onclick={() => newPage(view.room)}
        ><Icon name="plus" size={14} />New page</button
      >
    </div>
    {#each roomPages as p (p.id)}{@const who = work.person(p.author)}<button
        class="doc-row"
        onclick={() => workNav.go({ kind: 'page', id: p.id })}
        ><span class="doc-icon">{p.icon ?? '📄'}</span><strong>{p.title || 'Untitled'}</strong><span
          class="muted"
          >{who?.name} · {new Date(p.createdAt).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
          })}</span
        ></button
      >{:else}<p class="muted">
        No pages here yet. Meeting notes and specs for this room will live here.
      </p>{/each}
  </div>
{:else if pageView}{#await pageView then P}{#key view.id}<P.default
        work={docs}
        {space}
        id={view.id}
      />{/key}{/await}{/if}

<style>
  .error {
    color: var(--danger, #c0392b);
  }
  .board-view {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .board-switcher {
    display: flex;
    gap: 4px;
    padding: 10px 20px 0;
    border-bottom: 1px solid var(--border);
  }
  .board-switcher button {
    padding: 6px 10px;
    border-radius: 7px 7px 0 0;
    font-size: 13px;
    color: var(--muted);
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
  }
  .board-switcher button[aria-selected='true'] {
    color: var(--text);
    font-weight: 600;
    border-bottom-color: var(--accent);
  }
  .board-switcher .new {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--faint);
  }
  .docs-list {
    flex: 1;
    overflow: auto;
    padding: 24px 32px;
    max-width: 820px;
  }
  .docs-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }
  .docs-head h2 {
    font-size: 17px;
  }
  .docs-head :global(.button) {
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
  .doc-row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 11px 12px;
    border-radius: 9px;
    text-align: left;
    border-bottom: 1px solid var(--border);
  }
  .doc-row:hover {
    background: var(--hover);
  }
  .doc-row strong {
    flex: 1;
    font-weight: 600;
  }
  .doc-row span.muted {
    font-size: 13px;
  }
  .doc-icon {
    font-size: 17px;
  }
</style>
