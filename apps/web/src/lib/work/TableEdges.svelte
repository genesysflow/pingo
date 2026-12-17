<script lang="ts">
  import type { Editor } from '@tiptap/core';
  import { onMount } from 'svelte';
  import { moveAxis } from './rich';
  let { editor }: { editor: Editor } = $props();
  let cell: HTMLTableCellElement | null = null;
  let armed = false;
  let dragging: 'row' | 'column' | null = null;
  let position = $state<{ left: number; top: number; right: number; bottom: number } | null>(null);
  function geometry() {
    if (!cell?.isConnected) return (position = null);
    const wrapper = cell.closest('.tableWrapper');
    const page = editor.view.dom.closest('.page-editor');
    if (!wrapper || !page) return (position = null);
    const box = page.getBoundingClientRect(),
      r = cell.getBoundingClientRect(),
      table = wrapper.getBoundingClientRect();
    if (!r.height || r.right < table.left || r.left > table.right) return (position = null);
    position = {
      left: table.left - box.left,
      top: table.top - box.top,
      right: Math.min(r.right, table.right) - box.left,
      bottom: r.bottom - box.top,
    };
  }
  function focusCell() {
    if (!cell?.isConnected || !editor.isEditable) return false;
    const pos = editor.view.posAtDOM(cell, 0);
    return editor.commands.setTextSelection(pos + 1);
  }
  function drag(event: DragEvent, axis: 'row' | 'column') {
    if (!focusCell()) return event.preventDefault();
    dragging = axis;
    event.dataTransfer?.setData('application/x-pingo-table', axis);
  }
  function drop(event: DragEvent) {
    if (!dragging || !cell) return;
    event.preventDefault();
    event.stopPropagation();
    const target = (event.target as Element).closest<HTMLTableCellElement>('td,th');
    const index = (c: HTMLTableCellElement) =>
      dragging === 'row' ? (c.parentElement as HTMLTableRowElement).rowIndex : c.cellIndex;
    if (target && cell.closest('table') === target.closest('table') && index(cell) !== index(target)) {
      moveAxis(editor, dragging, index(cell), index(target));
    }
    armed = false;
    dragging = null;
    position = null;
  }
  onMount(() => {
    const view = editor.view.dom;
    const wrapper = view.closest('.page-editor')!;
    const hover = (event: Event) => {
      if (armed || dragging) return;
      const target = event.target as HTMLElement;
      if (target.closest('.edge')) return;
      const next = target.closest<HTMLTableCellElement>('td,th');
      if (!next || !view.contains(next)) {
        if (!target.closest('.tableWrapper')) position = null;
        cell = null;
        return;
      }
      if (cell !== next) {
        cell = next;
        geometry();
      }
    };
    const leave = () => {
      if (!armed && !dragging) {
        position = null;
        cell = null;
      }
    };
    wrapper.addEventListener('mousemove', hover);
    wrapper.addEventListener('mouseleave', leave);
    view.addEventListener('drop', drop, true);
    view.addEventListener('scroll', geometry, true);
    const resize = new ResizeObserver(geometry);
    resize.observe(view);
    return () => {
      wrapper.removeEventListener('mousemove', hover);
      wrapper.removeEventListener('mouseleave', leave);
      resize.disconnect();
      view.removeEventListener('drop', drop, true);
      view.removeEventListener('scroll', geometry, true);
    };
  });
</script>

<svelte:window onmouseup={() => (armed = false)} />
{#if position}
  <button
    class="edge"
    style:left={position.left - 16 + 'px'}
    style:top={position.bottom - 16 + 'px'}
    title="Add row below or drag row"
    aria-label="Insert row here"
    onmousedown={() => (armed = true)}
    onmouseup={() => (armed = false)}
    draggable="true"
    ondragstart={(e) => drag(e, 'row')}
    ondragend={() => {
      dragging = null;
      armed = false;
    }}
    onclick={() => focusCell() && editor.chain().focus().addRowAfter().run()}>+</button
  >
  <button
    class="edge"
    style:left={position.right - 16 + 'px'}
    style:top={position.top - 16 + 'px'}
    title="Add column or drag column"
    aria-label="Insert column here"
    onmousedown={() => (armed = true)}
    onmouseup={() => (armed = false)}
    draggable="true"
    ondragstart={(e) => drag(e, 'column')}
    ondragend={() => {
      dragging = null;
      armed = false;
    }}
    onclick={() => focusCell() && editor.chain().focus().addColumnAfter().run()}>+</button
  >
{/if}

<style>
  .edge {
    position: absolute;
    background: var(--raised);
    width: 16px;
    height: 16px;
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 0;
    display: grid;
    place-items: center;
    cursor: grab;
    line-height: 1;
    z-index: 7;
    color: var(--muted);
  }
  .edge:hover {
    background: var(--accent);
    color: var(--on-accent);
  }
</style>
