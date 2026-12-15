<script lang="ts">
  // W0 prototype sidebar sections: the space's boards, and the Docs page tree (nested, Notion style).
  import { SvelteSet } from 'svelte/reactivity';
  import Icon from '../components/Icon.svelte';
  import type { Work } from './store.svelte';
  import type { WorkView } from './ui.svelte';

  let {
    work,
    space,
    view,
    go,
  }: { work: Work; space: string; view: WorkView | null; go: (v: WorkView) => void } = $props();
  const open = new SvelteSet<string>();
  // Keep the open page visible: expand its ancestors.
  $effect(() => {
    if (view?.kind !== 'page') return;
    for (const p of work.trail(view.id).slice(0, -1)) open.add(p.id);
  });
  const currentBoard = $derived(view?.kind === 'board' && !view.room ? view.id : undefined);
  const currentPage = $derived(view?.kind === 'page' ? view.id : undefined);
</script>

<div class="section-label">
  <span>Boards</span><button
    aria-label="New board"
    title="New board"
    onclick={() => go({ kind: 'board', id: work.createBoard({ space }).id })}
    ><Icon name="plus" size={14} /></button
  >
</div>
<nav class="room-list" aria-label="Boards">
  {#each work.boardsIn(space) as b (b.id)}<button
      class="room-link"
      class:active={currentBoard === b.id}
      aria-current={currentBoard === b.id ? 'page' : undefined}
      onclick={() => go({ kind: 'board', id: b.id })}
      ><span class="tree-icon">{b.icon}</span><span class="conversation-name"
        >{b.name || 'Untitled board'}</span
      ></button
    >{/each}
</nav>
<div class="section-label">
  <span>Docs</span><button
    aria-label="New page"
    title="New page"
    onclick={() => go({ kind: 'page', id: work.createPage({ space }).id })}
    ><Icon name="plus" size={14} /></button
  >
</div>
<nav class="room-list doc-tree" aria-label="Docs">
  {@render tree(undefined, 0)}
</nav>

{#snippet tree(parent: string | undefined, depth: number)}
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
    {#if kids && open.has(p.id)}{@render tree(p.id, depth + 1)}{/if}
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
