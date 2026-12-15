<script lang="ts">
  // W0 prototype page: title, lazy editor, task picker (`#` or the toolbar) and a "Referenced in" rail.
  import { onDestroy, onMount, tick } from 'svelte';
  import Avatar from '../components/Avatar.svelte';
  import Icon from '../components/Icon.svelte';
  import type { Work } from './store.svelte';
  import { workNav, workUi } from './ui.svelte';
  import type { PageEditor } from './editor.svelte';

  let { work, space, id }: { work: Work; space: string; id: string } = $props();
  const page = $derived(work.page(id));
  const author = $derived(work.person(page?.author));
  let host = $state<HTMLDivElement>(),
    wrap = $state<HTMLDivElement>(),
    titleInput = $state<HTMLTextAreaElement>();
  let ed = $state.raw<PageEditor | null>(null),
    loadError = $state('');
  let picker = $state<{ x: number; y: number; hash: boolean; lineStart: boolean } | null>(null),
    query = $state(''),
    selected = $state(0);
  const matches = $derived(picker ? work.find(space, query) : []);
  const options = $derived([
    ...matches.map((t) => ({ id: t.id, label: `${work.key(t)} ${t.title}`, create: false })),
    ...(query.trim() ? [{ id: '', label: `Create task “${query.trim()}”`, create: true }] : []),
  ]);
  const embedded = $derived((work.embeds[id] ?? []).map((t) => work.task(t)).filter((t) => !!t));
  const mentions = $derived(
    Object.entries(work.chips)
      .filter(([, c]) => c.kind === 'page' && c.id === id)
      .map(([message]) => message),
  );

  onMount(() => {
    let dead = false;
    import('./editor.svelte')
      .then(({ startPageEditor }) => {
        if (dead || !page) return;
        ed = startPageEditor({
          element: host!,
          work,
          page: id,
          initial: page.initial,
          onTaskTrigger: (lineStart) => openPicker(true, lineStart),
        });
        if (page.title) ed.editor.commands.focus('end');
      })
      .catch((e) => (loadError = String(e)));
    if (page && !page.title) titleInput?.focus();
    return () => (dead = true);
  });
  onDestroy(() => ed?.destroy());
  $effect(() => {
    void page?.title;
    if (!titleInput) return;
    titleInput.style.height = 'auto';
    titleInput.style.height = `${titleInput.scrollHeight}px`;
  });

  async function openPicker(hash: boolean, lineStart = false) {
    if (!ed) return;
    const c = ed.caret(),
      box = wrap!.getBoundingClientRect();
    picker = { x: Math.max(0, c.left - box.left), y: c.bottom - box.top + 6, hash, lineStart };
    query = '';
    selected = 0;
    await tick();
    document.querySelector<HTMLInputElement>('.task-picker input')?.focus();
  }
  function choose(i: number) {
    const o = options[i];
    if (!o || !ed) return;
    const t = o.create ? work.createTask({ space, title: query, room: page?.room }) : work.task(o.id)!;
    ed.editor.view.focus();
    picker = null;
    ed.insertTask(t.id, `${work.key(t)} ${t.title}`);
  }
  /** Closes the picker and gives back what was typed: `#` text, or a heading for `# ` / `## ` at a line start. */
  function cancelPicker(space = false) {
    const p = picker;
    // Focus the editor before the picker input leaves the DOM, so the next keystroke lands in the page.
    ed?.editor.view.focus();
    picker = null;
    const chain = ed?.editor.chain();
    if (!p?.hash || !chain) return;
    const hashes = `#${query}`;
    if (space && p.lineStart && /^#{1,3}$/.test(hashes))
      chain.toggleHeading({ level: hashes.length as 1 | 2 | 3 }).run();
    else chain.insertContent(hashes + (space ? ' ' : '')).run();
  }
</script>

{#if page}<div class="page-layout">
    <article class="page-main">
      <textarea
        class="page-title"
        aria-label="Page title"
        placeholder="Untitled"
        maxlength="120"
        rows="1"
        bind:this={titleInput}
        value={page.title}
        oninput={(e) => work.rename(id, e.currentTarget.value.replace(/\n/g, ' '))}
        onkeydown={(e) => {
          if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) {
            e.preventDefault();
            ed?.editor.commands.focus('start');
          }
        }}></textarea>
      <p class="page-meta">
        {#if author}<Avatar name={author.name} color={author.color} size={18} />{author.name}{/if}
        · {new Date(page.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
        {#if page.room}· <button class="text-link" onclick={() => workNav.room(page.room!)}
            >#{work.roomName(page.room)}</button
          >{/if}
      </p>
      <div class="page-toolbar" role="toolbar" aria-label="Formatting">
        <button
          aria-label="Heading"
          title="Heading"
          onclick={() => ed?.editor.chain().focus().toggleHeading({ level: 2 }).run()}>H</button
        ><button
          aria-label="Bulleted list"
          title="Bulleted list"
          onclick={() => ed?.editor.chain().focus().toggleBulletList().run()}>•</button
        ><button
          aria-label="To-do list"
          title="To-do list"
          onclick={() => ed?.editor.chain().focus().toggleTaskList().run()}>☐</button
        ><span class="sep"></span><button
          class="embed"
          aria-label="Embed a task"
          title="Embed a task (#)"
          onclick={() => openPicker(false)}><Icon name="task" size={14} />Task</button
        >
      </div>
      <div class="page-editor" bind:this={wrap}>
        <div bind:this={host}></div>
        {#if !ed && !loadError}<p class="muted">Loading editor…</p>{/if}
        {#if loadError}<p class="error">{loadError}</p>{/if}
        {#if picker}<div
            class="task-picker"
            style:left="{picker.x}px"
            style:top="{picker.y}px"
            role="dialog"
            aria-label="Embed a task"
          >
            <input
              aria-label="Find a task"
              placeholder="Find or create a task"
              bind:value={query}
              oninput={() => (selected = 0)}
              onkeydown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  selected = Math.min(selected + 1, options.length - 1);
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  selected = Math.max(selected - 1, 0);
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  choose(selected);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelPicker();
                } else if (e.key === ' ' && /^#*$/.test(query)) {
                  // `# ` is a markdown heading (or plain text mid-line), not a task search.
                  e.preventDefault();
                  cancelPicker(true);
                } else if (e.key === 'Backspace' && !query) {
                  // Deleting the (never inserted) `#` just closes the picker.
                  e.preventDefault();
                  ed?.editor.view.focus();
                  picker = null;
                }
              }}
            />
            <div role="listbox" aria-label="Tasks">
              {#each options as o, i}<button
                  role="option"
                  aria-selected={i === selected}
                  class:selected={i === selected}
                  onmouseenter={() => (selected = i)}
                  onclick={() => choose(i)}
                  >{#if o.create}<Icon name="plus" size={13} />{:else}<Icon name="task" size={13} />{/if}<span
                    >{o.label}</span
                  ></button
                >{:else}<p class="muted">Type to find a task</p>{/each}
            </div>
          </div>{/if}
      </div>
    </article>
    <aside class="page-rail" aria-label="Page links">
      <h3>Tasks on this page</h3>
      {#each embedded as t (t.id)}<button class="rail-link" onclick={() => (workUi.peek = t.id)}
          ><span class="key">{work.key(t)}</span><span>{t.title}</span><small
            >{work.status(t.status).name}</small
          ></button
        >{:else}<p class="muted">Type # to embed one.</p>{/each}
      <h3>Referenced in</h3>
      {#each mentions as _m}<button class="rail-link" onclick={() => page.room && workNav.room(page.room)}
          ><Icon name="thread" size={13} /><span>Chat in #{work.roomName(page.room)}</span></button
        >{:else}<p class="muted">Nothing links here yet.</p>{/each}
    </aside>
  </div>{:else}<div class="empty-state"><h2>Page not found</h2></div>{/if}

<style>
  .page-layout {
    flex: 1;
    min-width: 0;
    display: flex;
    overflow: auto;
  }
  .page-main {
    flex: 1;
    min-width: 0;
    max-width: 760px;
    margin: 0 auto;
    padding: 36px 40px 80px;
  }
  .page-title {
    display: block;
    width: 100%;
    resize: none;
    overflow: hidden;
    line-height: 1.2;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 32px;
    font-weight: 700;
    letter-spacing: -0.01em;
    outline: none;
  }
  .page-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 6px 0 14px;
    color: var(--faint);
    font-size: 13px;
  }
  .text-link {
    color: var(--accent-text);
  }
  .page-toolbar {
    display: flex;
    gap: 2px;
    align-items: center;
    padding: 4px 0 10px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 14px;
  }
  .page-toolbar button {
    min-width: 30px;
    height: 28px;
    padding: 0 8px;
    border-radius: 6px;
    color: var(--muted);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
  }
  .page-toolbar button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .sep {
    width: 1px;
    height: 18px;
    background: var(--border);
    margin: 0 6px;
  }
  .page-editor {
    position: relative;
    font-size: 15.5px;
    line-height: 1.6;
  }
  .page-editor :global(.page-prose) {
    outline: none;
    min-height: 300px;
  }
  .page-editor :global(.page-prose > * + *) {
    margin-top: 0.5em;
  }
  .page-editor :global(h2) {
    font-size: 21px;
    margin-top: 1em;
  }
  .page-editor :global(ul),
  .page-editor :global(ol) {
    padding-left: 1.4em;
  }
  .page-editor :global(ul[data-type='taskList']) {
    list-style: none;
    padding-left: 0.2em;
  }
  .page-editor :global(ul[data-type='taskList'] li) {
    display: flex;
    gap: 8px;
  }
  /* An empty item's text column would otherwise collapse to zero width and be unclickable. */
  .page-editor :global(ul[data-type='taskList'] li > div) {
    flex: 1;
    min-width: 0;
  }
  .page-editor :global(p.is-editor-empty:first-child::before) {
    content: attr(data-placeholder);
    color: var(--faint);
    float: left;
    height: 0;
    pointer-events: none;
  }
  .page-editor :global(.task-chip) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding: 1px 8px 1px 5px;
    margin: 0 1px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--surface);
    font-size: 13.5px;
    line-height: 1.6;
    vertical-align: baseline;
    cursor: pointer;
  }
  .page-editor :global(.task-chip:hover),
  .page-editor :global(.ProseMirror-selectednode.task-chip) {
    border-color: var(--accent);
  }
  .page-editor :global(.task-chip-box) {
    width: 13px;
    height: 13px;
    border: 1.5px solid var(--border-strong);
    border-radius: 4px;
    font-size: 10px;
    line-height: 10px;
    text-align: center;
  }
  .page-editor :global(.task-chip-box.done) {
    background: var(--live);
    border-color: var(--live);
    color: white;
  }
  .page-editor :global(.task-chip-key) {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--faint);
  }
  .page-editor :global(.task-chip-status) {
    font-size: 11.5px;
    color: var(--muted);
    background: var(--raised);
    border-radius: 5px;
    padding: 0 5px;
  }
  .page-editor :global(.task-chip-status.s-doing) {
    background: var(--tint);
    color: var(--accent-text);
  }
  .page-editor :global(.task-chip-status.s-done) {
    color: var(--live);
  }
  .task-picker {
    position: absolute;
    z-index: 20;
    width: 340px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: var(--shadow);
    padding: 6px;
  }
  .task-picker input {
    width: 100%;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--page);
    color: var(--text);
    font: inherit;
    font-size: 13.5px;
    margin-bottom: 4px;
  }
  .task-picker [role='option'] {
    display: flex;
    gap: 8px;
    align-items: center;
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    text-align: left;
    font-size: 13.5px;
  }
  .task-picker [role='option'] span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .task-picker .selected {
    background: var(--tint);
  }
  .task-picker p {
    padding: 6px 8px;
    font-size: 13px;
  }
  .page-rail {
    width: 250px;
    flex-shrink: 0;
    padding: 36px 18px;
    border-left: 1px solid var(--border);
    font-size: 13px;
  }
  .page-rail h3 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--faint);
    margin: 0 0 6px;
  }
  .page-rail h3 + * {
    margin-top: 0;
  }
  .page-rail p {
    margin-bottom: 18px;
  }
  .rail-link {
    display: flex;
    gap: 6px;
    align-items: baseline;
    width: 100%;
    padding: 5px 6px;
    margin: 0 -6px 2px;
    border-radius: 6px;
    text-align: left;
  }
  .rail-link:hover {
    background: var(--hover);
  }
  .rail-link .key {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--faint);
  }
  .rail-link span:nth-child(2) {
    flex: 1;
    min-width: 0;
  }
  .rail-link small {
    color: var(--faint);
  }
  .rail-link:last-of-type {
    margin-bottom: 18px;
  }
</style>
