<script lang="ts">
  // W0 prototype: the main area for the Work board, a room's Board and Docs tabs, and a page.
  import Icon from '../components/Icon.svelte';
  import Board from './Board.svelte';
  import PageView from './PageView.svelte';
  import type { Work } from './store.svelte';
  import { workNav, type WorkView } from './ui.svelte';

  let { work, space, view }: { work: Work; space: string; view: WorkView } = $props();
  const roomPages = $derived(
    view.kind === 'docs'
      ? work.pages
          .filter((p) => p.space === space && p.room === view.room)
          .sort((a, b) => b.createdAt - a.createdAt)
      : [],
  );
  function newPage(room?: string) {
    const p = work.createPage({ space, room });
    workNav.go({ kind: 'page', id: p.id });
  }
</script>

{#if view.kind === 'board'}{#key view.room}<Board {work} {space} room={view.room} />{/key}
{:else if view.kind === 'docs'}<div class="docs-list">
    <div class="docs-head">
      <h2>Pages in #{work.roomName(view.room)}</h2>
      <button class="button primary small" onclick={() => newPage(view.room)}
        ><Icon name="plus" size={14} />New page</button
      >
    </div>
    {#each roomPages as p (p.id)}{@const who = work.person(p.author)}<button
        class="doc-row"
        onclick={() => workNav.go({ kind: 'page', id: p.id })}
        ><Icon name="page" size={16} /><strong>{p.title || 'Untitled'}</strong><span class="muted"
          >{who?.name} · {new Date(p.createdAt).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
          })}</span
        ></button
      >{:else}<p class="muted">
        No pages here yet. Meeting notes and specs for this room will live here.
      </p>{/each}
  </div>
{:else}{#key view.id}<PageView {work} {space} id={view.id} />{/key}{/if}

<style>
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
  .doc-row span {
    font-size: 13px;
  }
</style>
