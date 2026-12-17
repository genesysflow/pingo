<script lang="ts">
  import type { Editor } from '@tiptap/core';
  import { currentTable, filters, hasHeaderRow } from './rich';
  import { csv, download } from './rich-utils';
  import { onMount } from 'svelte';
  let { editor, editable }: { editor: Editor; editable: boolean } = $props();
  let context = $state.raw<ReturnType<typeof currentTable>>(),
    expanded = $state(false);
  const rows = $derived.by(() => {
    const result: string[][] = [];
    context?.node.forEach((row) => {
      const cells: string[] = [];
      row.forEach((c) => cells.push(c.textBetween(0, c.content.size, '\n')));
      result.push(cells);
    });
    return result;
  });
  const col = $derived(context?.column ?? 0);
  const active = $derived.by(() => {
    if (!context) return;
    const map = filters.getState(editor.state);
    return map?.has(context.pos) ? map.get(context.pos) : context.node.attrs.filter;
  });
  function filter(filter: { column: number; value: string } | null, shared = false) {
    if (!context) return;
    const { node, pos } = context;
    const tr = editor.state.tr;
    if (shared && editable) tr.setNodeMarkup(pos, undefined, { ...node.attrs, filter });
    tr.setMeta(filters, { pos, filter });
    editor.view.dispatch(tr);
  }
  onMount(() => {
    const refresh = () => {
      context = currentTable(editor);
    };
    editor.on('transaction', refresh);
    refresh();
    return () => {
      editor.off('transaction', refresh);
    };
  });
</script>

{#if context}
  <button aria-expanded={expanded} onclick={() => (expanded = !expanded)}
    >{active ? 'Filtered ▾' : 'More ▾'}</button
  >
  {#if expanded}
    {#if editable}
      <button onclick={() => editor.chain().focus().addRowBefore().run()}>Row above</button>
      <button onclick={() => editor.chain().focus().addColumnBefore().run()}>Column before</button>
      <button onclick={() => editor.chain().focus().toggleHeaderColumn().run()}>Header column</button>
      <button
        onclick={() =>
          editor.chain().focus().updateAttributes('table', { wide: !context?.node.attrs.wide }).run()}
        >{context.node.attrs.wide ? 'Standard width' : 'Full width'}</button
      >
      <button onclick={() => editor.chain().focus().mergeOrSplit().run()}>Merge / split</button>
      {#each ['left', 'center', 'right'] as align}<button
          onclick={() => editor.chain().focus().setCellAttribute('align', align).run()}>Align {align}</button
        >{/each}
    {/if}
    <select
      aria-label="Filter column"
      value={active?.column === col ? 'v' + active.value : ''}
      onchange={(e) =>
        filter(e.currentTarget.value ? { column: col, value: e.currentTarget.value.slice(1) } : null)}
    >
      <option value="">All values</option>
      {#each [...new Set(rows
            .slice(hasHeaderRow(context.node) ? 1 : 0)
            .map((row) => row[col] ?? ''))] as v}<option value={'v' + v}>{v || '(empty)'}</option>{/each}
    </select>
    {#if active}<button onclick={() => filter(null)}>Clear filter</button>{/if}
    {#if editable}<button onclick={() => filter(active ?? null, true)}>Save for everyone</button>{/if}
    <button onclick={() => download('table.csv', csv(rows), 'text/csv')}>Download CSV</button>
  {/if}
{/if}

<style>
  button,
  select {
    background: transparent;
    color: var(--muted);
    height: 26px;
    padding: 0 7px;
    font-size: 12px;
    border-radius: 5px;
    max-width: 180px;
  }
  button:hover,
  button[aria-expanded='true'] {
    background: var(--hover);
    color: var(--accent-text);
  }
  select {
    background: var(--surface);
    border: 1px solid var(--border);
  }
</style>
