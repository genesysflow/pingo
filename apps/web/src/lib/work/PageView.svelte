<script lang="ts">
  // W0 prototype page, Notion style: cover, icon, breadcrumbs, a toolbar-free editor with `/`, `#` and `[[`
  // menus, a hover block handle (drag, turn into, convert to task) and a bubble menu on selection.
  import { onDestroy, onMount } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import { covers, pageIcons, type Work } from './store.svelte';
  import { workNav } from './ui.svelte';
  import type { MenuState, PageEditor } from './editor.svelte';

  let { work, space, id }: { work: Work; space: string; id: string } = $props();
  const page = $derived(work.page(id));
  const trail = $derived(work.trail(id));
  const author = $derived(work.person(page?.author));
  const backlinks = $derived(work.backlinks(id));
  const chatRefs = $derived(Object.values(work.chips).filter((c) => c.kind === 'page' && c.id === id).length);

  let host = $state<HTMLDivElement>(),
    wrap = $state<HTMLDivElement>(),
    titleInput = $state<HTMLTextAreaElement>();
  let ed = $state.raw<PageEditor | null>(null),
    loadError = $state('');
  let menu = $state<MenuState | null>(null),
    selected = $state(0),
    navigated = false;
  let bubble = $state<{ left: number; top: number } | null>(null);
  let handle = $state<{ pos: number; top: number } | null>(null),
    blockMenu = $state<{ pos: number; top: number; kind: string } | null>(null);
  let iconMenu = $state(false);

  type Item = {
    key: string;
    label: string;
    hint?: string;
    glyph: string;
    words?: string;
    run: (s: MenuState) => void;
  };
  const textKinds = [
    ['text', 'Text', '¶', 'paragraph plain'],
    ['h1', 'Heading 1', 'H1', 'title big'],
    ['h2', 'Heading 2', 'H2', 'subtitle'],
    ['h3', 'Heading 3', 'H3', 'small'],
    ['bullet', 'Bulleted list', '•', 'ul unordered'],
    ['numbered', 'Numbered list', '1.', 'ol ordered'],
    ['todo', 'To-do list', '☐', 'checkbox checklist task'],
    ['toggle', 'Toggle list', '▸', 'details collapse'],
    ['quote', 'Quote', '❝', 'blockquote'],
    ['callout', 'Callout', '💡', 'note info'],
  ] as const;
  const targetBoard = () => work.boardFor(space, page?.room);

  function slashItems(): Item[] {
    const turn = (kind: string) => (s: MenuState) => {
      const c = ed!.replace(s);
      if (kind === 'text') c.setParagraph();
      else if (kind === 'h1' || kind === 'h2' || kind === 'h3')
        c.setHeading({ level: Number(kind[1]) as 1 | 2 | 3 });
      else if (kind === 'bullet') c.toggleBulletList();
      else if (kind === 'numbered') c.toggleOrderedList();
      else if (kind === 'todo') c.toggleTaskList();
      else if (kind === 'toggle') c.setDetails();
      else if (kind === 'quote') c.setBlockquote();
      else if (kind === 'callout') c.wrapIn('callout');
      c.run();
    };
    return [
      ...textKinds.map(([key, label, glyph, words]) => ({ key, label, glyph, words, run: turn(key) })),
      {
        key: 'divider',
        label: 'Divider',
        glyph: '—',
        words: 'hr line',
        run: (s) => ed!.replace(s).setHorizontalRule().run(),
      },
      {
        key: 'code',
        label: 'Code',
        glyph: '</>',
        words: 'snippet',
        run: (s) => ed!.replace(s).toggleCodeBlock().run(),
      },
      {
        key: 'task',
        label: 'Task',
        hint: 'Embed or create a task',
        glyph: '☑',
        words: 'issue ticket',
        run: (s) => ed!.replace(s).insertContent('#').run(),
      },
      {
        key: 'page',
        label: 'Page',
        hint: 'A new page inside this one',
        glyph: '📄',
        words: 'subpage doc',
        run: (s) => {
          const p = work.createPage({ space, parent: id });
          ed!.insertPage(s, p.id, 'Untitled');
          workNav.go({ kind: 'page', id: p.id });
        },
      },
      {
        key: 'link',
        label: 'Link to page',
        hint: 'Mention another page',
        glyph: '↗',
        words: 'mention ref',
        run: (s) => ed!.replace(s).insertContent('[[').run(),
      },
      ...work.boardsIn(space).map((b) => ({
        key: `board-${b.id}`,
        label: `Board: ${b.name || 'Untitled board'}`,
        hint: 'Live board view',
        glyph: b.icon,
        words: 'kanban database view',
        run: (s: MenuState) => ed!.insertBoard(s, b.id, b.name),
      })),
      {
        key: 'new-board',
        label: 'New board',
        hint: 'Create a board here',
        glyph: '＋',
        words: 'kanban database',
        run: (s) => {
          const b = work.createBoard({
            space,
            name: page?.title ? `${page.title} board` : 'New board',
            room: page?.room,
          });
          ed!.insertBoard(s, b.id, b.name);
        },
      },
    ];
  }
  const items = $derived.by((): Item[] => {
    if (!menu || !ed) return [];
    const q = menu.query.toLowerCase();
    if (menu.kind === 'slash')
      return slashItems().filter((i) => `${i.label} ${i.key} ${i.words ?? ''}`.toLowerCase().includes(q));
    if (menu.kind === 'task')
      return [
        ...work.find(space, menu.query).map((t) => ({
          key: t.id,
          label: `${work.key(t)} ${t.title}`,
          hint: work.status(t).name,
          glyph: '☑',
          run: (s: MenuState) => ed!.insertTask(s, t.id, `${work.key(t)} ${t.title}`),
        })),
        ...(menu.query.trim()
          ? [
              {
                key: 'create',
                label: `Create task “${menu.query}”`,
                hint: `in ${targetBoard().name}`,
                glyph: '＋',
                run: (s: MenuState) => {
                  const t = work.createTask({ board: targetBoard().id, title: s.query.replace(/-/g, ' ') });
                  ed!.insertTask(s, t.id, `${work.key(t)} ${t.title}`);
                },
              },
            ]
          : []),
      ];
    return [
      ...work.pages
        .filter((p) => p.space === space && p.id !== id && (p.title || 'Untitled').toLowerCase().includes(q))
        .slice(0, 8)
        .map((p) => ({
          key: p.id,
          label: p.title || 'Untitled',
          glyph: p.icon ?? '📄',
          run: (s: MenuState) => ed!.insertPage(s, p.id, p.title || 'Untitled'),
        })),
      ...(menu.query.trim()
        ? [
            {
              key: 'create',
              label: `New page “${menu.query}”`,
              hint: 'inside this page',
              glyph: '＋',
              run: (s: MenuState) => {
                const p = work.createPage({ space, parent: id, title: s.query });
                ed!.insertPage(s, p.id, p.title);
              },
            },
          ]
        : []),
    ];
  });
  const menuAt = $derived.by(() => {
    if (!menu || !ed || !wrap) return null;
    const c = ed.coords(menu.from),
      box = wrap.getBoundingClientRect();
    return { left: c.left - box.left, top: c.bottom - box.top + 6 };
  });

  function onMenu(s: MenuState | null) {
    if (!s || !menu || s.kind !== menu.kind || s.query !== menu.query) {
      selected = 0;
      navigated = false;
    }
    menu = s;
  }
  function onMenuKey(e: KeyboardEvent, s: MenuState) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return false;
      e.preventDefault();
      navigated = true;
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      // A bare `#` followed by Enter is just text and a new line, unless you picked something.
      if (!items.length || (s.kind !== 'slash' && !s.query && !navigated)) return false;
      e.preventDefault();
      items[Math.min(selected, items.length - 1)].run(s);
      return true;
    }
    if (e.key === 'Escape') {
      ed?.dismiss(s);
      return true;
    }
    return false;
  }

  let focusWanted = false;
  onMount(() => {
    let dead = false;
    import('./editor.svelte')
      .then(({ startPageEditor }) => {
        if (dead || !page || !host) return;
        ed = startPageEditor({
          element: host,
          work,
          page: id,
          initial: page.initial,
          onMenu,
          onMenuKey,
          onBubble: (at) => (bubble = at),
        });
        if (focusWanted) ed.editor.commands.focus('start');
        // Never steal focus from the title while someone is still typing it.
        else if (page.title && document.activeElement !== titleInput) ed.editor.commands.focus('end');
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

  function hover(e: MouseEvent) {
    if (!ed || !wrap || blockMenu || menu) return;
    const b = ed.blockAt(e.clientY);
    if (!b) return;
    const box = wrap.getBoundingClientRect(),
      r = b.dom.getBoundingClientRect();
    const top = r.top - box.top + Math.min(r.height, 30) / 2 - 12;
    if (handle?.pos !== b.pos || handle.top !== top) handle = { pos: b.pos, top };
  }
  function openBlockMenu() {
    if (!handle || !ed) return;
    blockMenu = { ...handle, kind: ed.kind(handle.pos) };
  }
  function blockAction(fn: (pos: number) => void) {
    const b = blockMenu;
    blockMenu = null;
    handle = null;
    if (b && ed) fn(b.pos);
  }
  const textual = (kind: string) =>
    ['paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'blockquote'].includes(kind);
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && (blockMenu || iconMenu)) {
      blockMenu = null;
      iconMenu = false;
    }
  }}
/>
{#if page}<div class="page-scroll">
    <nav class="crumbs" aria-label="Breadcrumbs">
      {#each trail as p, i (p.id)}{#if i}<span class="sep">/</span>{/if}<button
          aria-current={p.id === id ? 'page' : undefined}
          onclick={() => workNav.go({ kind: 'page', id: p.id })}
          >{p.icon ?? '📄'} {p.title || 'Untitled'}</button
        >{/each}
    </nav>
    {#if page.cover}<div class="page-cover" style:background={page.cover}>
        <div class="cover-actions">
          <button
            class="button small"
            onclick={() =>
              work.updatePage(id, { cover: covers[(covers.indexOf(page.cover!) + 1) % covers.length] })}
            >Change cover</button
          ><button class="button small" onclick={() => work.updatePage(id, { cover: undefined })}
            >Remove</button
          >
        </div>
      </div>{/if}
    <div class="page-column" class:has-cover={!!page.cover}>
      <div class="page-head">
        {#if page.icon}<div class="icon-wrap">
            <button class="page-icon" aria-label="Change page icon" onclick={() => (iconMenu = !iconMenu)}
              >{page.icon}</button
            >
          </div>{/if}
        <div class="head-actions">
          {#if !page.icon}<button onclick={() => (iconMenu = !iconMenu)}>☺ Add icon</button>{/if}
          {#if !page.cover}<button
              onclick={() => work.updatePage(id, { cover: covers[id.length % covers.length] })}
              >▭ Add cover</button
            >{/if}
        </div>
        {#if iconMenu}<div class="icon-menu" role="group" aria-label="Page icons">
            {#each pageIcons as icon}<button
                onclick={() => {
                  work.updatePage(id, { icon });
                  iconMenu = false;
                }}>{icon}</button
              >{/each}<button
              class="remove"
              onclick={() => {
                work.updatePage(id, { icon: undefined });
                iconMenu = false;
              }}>Remove</button
            >
          </div>{/if}
        <textarea
          class="page-title"
          aria-label="Page title"
          placeholder="Untitled"
          maxlength="120"
          rows="1"
          bind:this={titleInput}
          value={page.title}
          oninput={(e) => work.updatePage(id, { title: e.currentTarget.value.replace(/\n/g, ' ') })}
          onkeydown={(e) => {
            if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) {
              e.preventDefault();
              // The editor loads lazily; focus it as soon as it exists.
              if (ed) ed.editor.commands.focus('start');
              else focusWanted = true;
            }
          }}></textarea>
        <p class="page-meta">
          {author?.name ?? 'Someone'} · {new Date(page.createdAt).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
          })}
          {#if page.room}· <button class="text-link" onclick={() => workNav.room(page.room!)}
              >#{work.roomName(page.room)}</button
            >{/if}
        </p>
        {#if backlinks.length || chatRefs}<div class="backlinks" aria-label="Linked from">
            <span>Linked from</span>
            {#each backlinks as p (p.id)}<button onclick={() => workNav.go({ kind: 'page', id: p.id })}
                >{p.icon ?? '📄'} {p.title || 'Untitled'}</button
              >{/each}
            {#if chatRefs && page.room}<button onclick={() => workNav.room(page.room!)}
                ><Icon name="thread" size={12} /> #{work.roomName(page.room)}</button
              >{/if}
          </div>{/if}
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="page-editor"
        bind:this={wrap}
        onmousemove={hover}
        onmouseleave={() => !blockMenu && (handle = null)}
      >
        <div bind:this={host}></div>
        {#if !ed && !loadError}<p class="muted">Loading editor…</p>{/if}
        {#if loadError}<p class="error">{loadError}</p>{/if}
        {#if handle && ed}<div class="block-handle" style:top="{handle.top}px">
            <button
              aria-label="Add a block below"
              title="Add a block below"
              onclick={() => ed?.addBelow(handle!.pos)}><Icon name="plus" size={15} /></button
            ><button
              aria-label="Block menu"
              title="Drag to move, click for options"
              draggable="true"
              ondragstart={(e) => ed?.dragBlock(handle!.pos, e)}
              ondragend={() => (handle = null)}
              onclick={openBlockMenu}><Icon name="grip" size={15} /></button
            >
          </div>{/if}
        {#if blockMenu}<div
            class="block-menu"
            style:top="{blockMenu.top + 28}px"
            role="menu"
            aria-label="Block options"
          >
            {#if textual(blockMenu.kind)}<p>Turn into</p>
              {#each textKinds as [key, label, glyph]}<button
                  role="menuitem"
                  onclick={() => blockAction((pos) => ed!.turnInto(pos, key))}
                  ><span class="glyph">{glyph}</span>{label}</button
                >{/each}
              <hr />
              <button
                role="menuitem"
                onclick={() =>
                  blockAction((pos) =>
                    ed!.convertToTasks(pos, (title) => {
                      const t = work.createTask({ board: targetBoard().id, title });
                      return { id: t.id, label: `${work.key(t)} ${t.title}` };
                    }),
                  )}
                ><span class="glyph">☑</span>{blockMenu.kind.endsWith('List')
                  ? 'Convert items to tasks'
                  : 'Convert to task'}</button
              >{/if}
            <button role="menuitem" onclick={() => blockAction((pos) => ed!.duplicate(pos))}
              ><span class="glyph">⧉</span>Duplicate</button
            ><button role="menuitem" onclick={() => blockAction((pos) => ed!.move(pos, -1))}
              ><span class="glyph">↑</span>Move up</button
            ><button role="menuitem" onclick={() => blockAction((pos) => ed!.move(pos, 1))}
              ><span class="glyph">↓</span>Move down</button
            ><button role="menuitem" class="danger" onclick={() => blockAction((pos) => ed!.remove(pos))}
              ><span class="glyph">✕</span>Delete</button
            >
          </div>{/if}
        {#if menu && menuAt && (items.length || menu.kind !== 'task')}<div
            class="inline-menu"
            style:left="{menuAt.left}px"
            style:top="{menuAt.top}px"
            role="listbox"
            aria-label={menu.kind === 'slash' ? 'Blocks' : menu.kind === 'task' ? 'Tasks' : 'Pages'}
          >
            <p class="menu-title">
              {menu.kind === 'slash' ? 'Blocks' : menu.kind === 'task' ? 'Tasks' : 'Link to page'}
            </p>
            {#each items as item, i (item.key)}<button
                role="option"
                aria-selected={i === selected}
                class:selected={i === selected}
                onmousedown={(e) => {
                  e.preventDefault();
                  item.run(menu!);
                }}
                onmouseenter={() => (selected = i)}
                ><span class="glyph">{item.glyph}</span><span class="label">{item.label}</span
                >{#if item.hint}<small>{item.hint}</small>{/if}</button
              >{:else}<p class="muted">No results</p>{/each}
          </div>{/if}
      </div>
    </div>
  </div>
  {#if bubble && ed}<div
      class="bubble"
      style:left="{bubble.left}px"
      style:top="{bubble.top - 44}px"
      role="toolbar"
      aria-label="Format"
    >
      {#each [['bold', 'B', 'Bold'], ['italic', 'I', 'Italic'], ['strike', 'S', 'Strikethrough'], ['code', '<>', 'Code']] as [mark, glyph, label]}<button
          aria-label={label}
          class:active={ed.editor.isActive(mark)}
          onmousedown={(e) => {
            e.preventDefault();
            ed!.editor.chain().focus().toggleMark(mark).run();
          }}>{glyph}</button
        >{/each}<span class="sep"></span><button
        aria-label="Turn into task"
        onmousedown={(e) => {
          e.preventDefault();
          const { from, to } = ed!.editor.state.selection;
          const text = ed!.editor.state.doc.textBetween(from, to, ' ').trim();
          if (!text) return;
          const t = work.createTask({ board: targetBoard().id, title: text });
          ed!.editor
            .chain()
            .focus()
            .insertContentAt(
              { from, to },
              { type: 'taskRef', attrs: { id: t.id, label: `${work.key(t)} ${t.title}` } },
            )
            .run();
        }}>☑ Task</button
      >
    </div>{/if}
{:else}<div class="empty-state"><h2>Page not found</h2></div>{/if}

<style>
  .page-scroll {
    flex: 1;
    min-width: 0;
    overflow: auto;
  }
  .page-cover {
    height: 190px;
    position: relative;
  }
  .cover-actions {
    position: absolute;
    right: 24px;
    bottom: 12px;
    display: flex;
    gap: 6px;
    opacity: 0;
    transition: opacity 0.15s;
  }
  .page-cover:hover .cover-actions {
    opacity: 1;
  }
  .page-column {
    max-width: 760px;
    margin: 0 auto;
    padding: 30px 64px 120px;
  }
  .crumbs {
    position: sticky;
    top: 0;
    z-index: 6;
    padding: 10px 16px;
    background: var(--page);
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px;
    font-size: 13px;
    color: var(--muted);
  }
  .crumbs button {
    padding: 2px 6px;
    border-radius: 5px;
  }
  .crumbs button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .crumbs .sep {
    color: var(--faint);
  }
  .page-head {
    position: relative;
  }
  .page-icon {
    font-size: 64px;
    line-height: 1;
    padding: 4px;
    border-radius: 10px;
  }
  .has-cover {
    padding-top: 0;
  }
  .has-cover .page-icon {
    margin-top: -42px;
  }
  .page-icon:hover {
    background: var(--hover);
  }
  .head-actions {
    display: flex;
    gap: 4px;
    margin: 6px 0 2px;
    min-height: 26px;
    opacity: 0.25;
    transition: opacity 0.15s;
  }
  .page-head:hover .head-actions,
  .head-actions:focus-within {
    opacity: 1;
  }
  .head-actions button {
    font-size: 13px;
    color: var(--muted);
    padding: 3px 8px;
    border-radius: 6px;
  }
  .head-actions button:hover {
    background: var(--hover);
  }
  .icon-menu {
    position: absolute;
    z-index: 30;
    top: 76px;
    left: 0;
    display: grid;
    grid-template-columns: repeat(8, 34px);
    gap: 2px;
    padding: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: var(--shadow);
  }
  .icon-menu button {
    height: 34px;
    font-size: 20px;
    border-radius: 6px;
  }
  .icon-menu button:hover {
    background: var(--hover);
  }
  .icon-menu .remove {
    grid-column: 1 / -1;
    font-size: 13px;
    color: var(--muted);
  }
  .page-title {
    display: block;
    width: 100%;
    resize: none;
    overflow: hidden;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 40px;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.015em;
    outline: none;
    padding: 0;
  }
  .page-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    margin: 6px 0 4px;
    color: var(--faint);
    font-size: 13px;
  }
  .text-link {
    color: var(--accent-text);
  }
  .backlinks {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    font-size: 12.5px;
    color: var(--faint);
    margin-bottom: 6px;
  }
  .backlinks button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 6px;
    background: var(--raised);
    color: var(--muted);
  }
  .backlinks button:hover {
    color: var(--text);
  }
  .page-editor {
    position: relative;
    margin-top: 18px;
    font-size: 16px;
    line-height: 1.65;
  }
  .page-editor :global(.page-prose) {
    outline: none;
    min-height: 320px;
    padding-bottom: 40vh;
  }
  .page-editor :global(.page-prose > *) {
    margin: 2px 0;
  }
  .page-editor :global(.page-prose h1) {
    font-size: 30px;
    margin-top: 1.1em;
  }
  .page-editor :global(.page-prose h2:not(.column-head)) {
    font-size: 23px;
    margin-top: 1em;
  }
  .page-editor :global(.page-prose h3) {
    font-size: 19px;
    margin-top: 0.8em;
  }
  .page-editor :global(ul),
  .page-editor :global(ol) {
    padding-left: 1.5em;
  }
  .page-editor :global(blockquote) {
    border-left: 3px solid var(--text);
    padding-left: 14px;
    margin-left: 2px;
  }
  .page-editor :global(.page-prose hr) {
    border: 0;
    border-top: 1px solid var(--border-strong);
    margin: 14px 0;
  }
  .page-editor :global(pre) {
    background: var(--raised);
    border-radius: 8px;
    padding: 12px 14px;
    font-family: var(--font-mono);
    font-size: 13.5px;
  }
  .page-editor :global(.callout) {
    display: flex;
    gap: 10px;
    padding: 12px 16px;
    border-radius: 8px;
    background: var(--raised);
  }
  .page-editor :global(.callout-emoji) {
    font-size: 18px;
    line-height: 1.5;
  }
  .page-editor :global(.callout-body) {
    flex: 1;
    min-width: 0;
  }
  .page-editor :global(.toggle) {
    display: flex;
    gap: 4px;
  }
  .page-editor :global(.toggle > button) {
    width: 22px;
    height: 26px;
    flex-shrink: 0;
    color: var(--muted);
  }
  .page-editor :global(.toggle > button::before) {
    content: '▸';
    display: inline-block;
    transition: transform 0.15s;
  }
  .page-editor :global(.toggle.is-open > button::before) {
    transform: rotate(90deg);
  }
  .page-editor :global(.toggle > div) {
    flex: 1;
    min-width: 0;
  }
  .page-editor :global(.toggle summary) {
    list-style: none;
    font-weight: 500;
  }
  .page-editor :global(.toggle summary::-webkit-details-marker) {
    display: none;
  }
  .page-editor :global(.toggle:not(.is-open) [data-type='detailsContent']) {
    display: none;
  }
  .page-editor :global(ul[data-type='taskList']) {
    list-style: none;
    padding-left: 0.2em;
  }
  .page-editor :global(ul[data-type='taskList'] li) {
    display: flex;
    gap: 8px;
  }
  .page-editor :global(ul[data-type='taskList'] li[data-checked='true'] > div) {
    color: var(--faint);
    text-decoration: line-through;
  }
  /* An empty item's text column would otherwise collapse to zero width and be unclickable. */
  .page-editor :global(ul[data-type='taskList'] li > div) {
    flex: 1;
    min-width: 0;
  }
  .page-editor :global(.is-empty::before) {
    content: attr(data-placeholder);
    color: var(--faint);
    float: left;
    height: 0;
    pointer-events: none;
  }
  .page-editor :global(.task-chip),
  .page-editor :global(.page-chip) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding: 0 8px 0 5px;
    margin: 0 1px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--surface);
    font-size: 14px;
    line-height: 1.7;
    vertical-align: baseline;
    cursor: pointer;
  }
  .page-editor :global(.page-chip) {
    border-color: transparent;
    background: transparent;
    padding-left: 2px;
    font-weight: 500;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .page-editor :global(.task-chip:hover),
  .page-editor :global(.page-chip:hover),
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
  .page-editor :global(.task-chip-status.c-doing) {
    background: var(--tint);
    color: var(--accent-text);
  }
  .page-editor :global(.task-chip-status.c-done) {
    color: var(--live);
  }
  .page-editor :global(.ProseMirror-selectednode.board-embed) {
    outline: 2px solid var(--accent);
    border-radius: 12px;
  }
  .block-handle {
    position: absolute;
    left: -54px;
    display: flex;
    gap: 1px;
    z-index: 5;
  }
  .block-handle button {
    width: 24px;
    height: 24px;
    border-radius: 5px;
    display: grid;
    place-items: center;
    color: var(--faint);
    cursor: pointer;
  }
  .block-handle button[draggable='true'] {
    cursor: grab;
  }
  .block-handle button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .block-menu,
  .inline-menu {
    position: absolute;
    z-index: 40;
    width: 280px;
    max-height: 340px;
    overflow: auto;
    padding: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: var(--shadow);
    font-size: 14px;
    line-height: 1.3;
  }
  .block-menu {
    left: -54px;
    width: 230px;
  }
  .block-menu p,
  .menu-title {
    font-size: 11.5px;
    color: var(--faint);
    padding: 4px 8px;
    margin: 0;
  }
  .block-menu hr {
    border: 0;
    border-top: 1px solid var(--border);
    margin: 4px 0;
  }
  .block-menu button,
  .inline-menu button {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    text-align: left;
  }
  .block-menu button:hover,
  .inline-menu .selected {
    background: var(--hover);
  }
  .block-menu .danger {
    color: var(--danger);
  }
  .glyph {
    width: 26px;
    height: 26px;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--page);
    font-size: 13px;
    font-weight: 600;
  }
  .inline-menu .label {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .inline-menu small {
    color: var(--faint);
    font-size: 12px;
    white-space: nowrap;
  }
  .inline-menu > p.muted {
    padding: 6px 8px;
  }
  .bubble {
    position: fixed;
    z-index: 50;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 1px;
    padding: 3px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    box-shadow: var(--shadow);
  }
  .bubble button {
    min-width: 28px;
    height: 28px;
    padding: 0 6px;
    border-radius: 5px;
    font-weight: 600;
    font-size: 13px;
  }
  .bubble button:hover,
  .bubble button.active {
    background: var(--hover);
    color: var(--accent-text);
  }
  .bubble .sep {
    width: 1px;
    height: 18px;
    background: var(--border);
    margin: 0 3px;
  }
</style>
