<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { api, useMutation, useQuery, errorMessage } from '../data';
  import type { Editor, JSONContent } from '@tiptap/core';
  import { Plugin, PluginKey } from '@tiptap/pm/state';
  import { Decoration, DecorationSet } from '@tiptap/pm/view';
  import { isChangeOrigin } from '@tiptap/extension-collaboration';
  import { diffLines } from 'diff';
  import {
    ListTree,
    MessagesSquare,
    Ellipsis,
    History,
    Maximize2,
    FileDown,
    Printer,
    Files,
    X,
  } from '@lucide/svelte';
  import {
    anchor,
    locate,
    quote,
    pack,
    unpack,
    templates,
    sections,
    exportMarkdown,
    printPage,
  } from './doc-tools';
  let {
    editor,
    page,
    title,
    editable,
    members,
    pages,
    wide = $bindable(),
    panel = $bindable(),
    rename,
    report,
  }: {
    editor: Editor;
    page: string;
    title: string;
    editable: boolean;
    members: { name: string; user: string }[];
    pages: { _id: string; title: string }[];
    wide: boolean;
    panel: string;
    rename: (t: string) => void;
    report: (e: unknown) => void;
  } = $props();
  const comments = useQuery(api.docs.comments, () => ({ page }));
  const comment = useMutation(api.docs.comment),
    resolve = useMutation(api.docs.resolve),
    checkpoint = useMutation(api.docs.checkpoint);
  let reply = $state(''),
    draft = $state(''),
    selection = $state(''),
    showResolved = $state(false),
    posting = $state(false);
  let composer = $state<HTMLTextAreaElement>();
  const all = $derived(comments.data ?? []);
  const roots = $derived(all.filter((c) => !c.parent && c.resolved === showResolved));
  const person = (user: string) => members.find((m) => m.user === user)?.name ?? 'Former member';
  const date = (at: number) =>
    new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let headings = $state<{ pos: number; level: number; label: string }[]>([]),
    active = $state(-1);
  let selected = $state(''),
    source = $state(''),
    pending = $state(false);
  const versions = useQuery(api.docs.versions, () =>
    panel === 'History' ? { page } : panel === 'Templates' && source ? { page: source } : 'skip',
  );
  const current = $derived(
    panel === 'History' ? selected : panel === 'Templates' && source ? versions.data?.[0]?.id : '',
  );
  const version = useQuery(api.docs.version, () => (current ? { version: current } : 'skip'));
  const preview = $derived.by(() => {
    if (!version.data) return;
    try {
      return unpack(version.data, editor);
    } catch {
      return null;
    }
  });
  const changes = $derived.by(() => {
    if (!preview || panel !== 'History') return [];
    const text = preview.textBetween(0, preview.content.size, '\n');
    return (
      diffLines(text, editor.getText({ blockSeparator: '\n' }), { maxEditLength: 2000 }) ?? [
        { value: text, added: false, removed: false },
      ]
    );
  });
  function toggle(name: string) {
    if (name === 'History') flush();
    panel = panel === name ? '' : name;
    if (panel !== 'History') selected = '';
    if (panel !== 'Templates') source = '';
  }
  export function startComment() {
    selection = anchor(editor);
    reply = '';
    showResolved = false;
    panel = 'Comments';
    void tick().then(() => composer?.focus());
  }
  async function submit() {
    if (!draft.trim() || posting) return;
    posting = true;
    try {
      const mentions = members
        .filter((m) =>
          draft
            .split('@' + m.name)
            .slice(1)
            .some((rest) => !rest || /^[\s.,!?:;]/.test(rest)),
        )
        .map((m) => m.user);
      await comment({
        page,
        parent: reply || undefined,
        body: draft.trim(),
        anchor: reply ? '' : selection,
        mentions,
      });
      draft = '';
      selection = '';
      reply = '';
    } catch (e) {
      report(e);
    } finally {
      posting = false;
    }
  }
  function jump(raw: string) {
    const range = locate(editor, raw);
    if (range) editor.chain().focus().setTextSelection(range).scrollIntoView().run();
    else report(new Error('The commented text has been removed.'));
  }
  const key = new PluginKey('docComments');
  let anchors: { id: string; anchor: string }[] = [];
  $effect(() => {
    anchors = all.filter((c) => c.anchor && !c.resolved);
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(key, true));
  });
  let timer: ReturnType<typeof setTimeout> | undefined,
    dirty = false,
    started = false;
  async function save(json: JSONContent = editor.getJSON(), name = title) {
    if (!editable) return;
    await checkpoint({ page, title: name, data: pack(json) });
  }
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!dirty || editor.isDestroyed) return;
    dirty = false;
    void save().catch((e) => {
      dirty = true;
      report(e);
    });
  }
  export function beforeRename() {
    if (!editable) return;
    if (!started) {
      started = true;
      void save().catch(report);
    }
    queue();
  }
  function queue() {
    if (!timer) timer = setTimeout(flush, 60000);
    dirty = true;
  }
  function track() {
    const next: typeof headings = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading' && node.textContent)
        next.push({ pos, label: node.textContent, level: node.attrs.level });
    });
    headings = next;
  }
  onMount(() => {
    const scroll = editor.view.dom.closest('.page-scroll');
    const onScroll = () => {
      if (panel !== 'Contents' || !scroll) return;
      const limit = scroll.getBoundingClientRect().top + 110;
      active =
        headings
          .filter((h) => (editor.view.nodeDOM(h.pos) as HTMLElement)?.getBoundingClientRect().top <= limit)
          .at(-1)?.pos ?? -1;
    };
    scroll?.addEventListener('scroll', onScroll, { passive: true });
    editor.registerPlugin(
      new Plugin({
        key,
        props: {
          decorations(state) {
            const marks: Decoration[] = [];
            for (const c of anchors) {
              const r = locate(editor, c.anchor);
              if (r && r.to <= state.doc.content.size)
                marks.push(Decoration.inline(r.from, r.to, { class: 'comment-anchor', 'data-thread': c.id }));
            }
            return DecorationSet.create(state.doc, marks);
          },
          handleClick(_view, _pos, event) {
            const target = (event.target as HTMLElement).closest<HTMLElement>('[data-thread]');
            if (!target) return false;
            panel = 'Comments';
            showResolved = false;
            void tick().then(() =>
              document
                .getElementById('thread-' + target.dataset.thread)
                ?.scrollIntoView({ block: 'nearest' }),
            );
            return false;
          },
        },
      }),
    );
    track();
    const update = ({ transaction }: import('@tiptap/core').EditorEvents['update']) => {
      track();
      if (!editable || !transaction.docChanged || isChangeOrigin(transaction)) return;
      if (!started) {
        started = true;
        if (
          transaction.before.textContent ||
          transaction.before.childCount > 1 ||
          transaction.before.firstChild?.type.name !== 'paragraph'
        )
          void save(transaction.before.toJSON()).catch(report);
      }
      queue();
    };
    editor.on('update', update);
    window.addEventListener('pagehide', flush);
    return () => {
      scroll?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', flush);
      editor.off('update', update);
      if (!editor.isDestroyed) editor.unregisterPlugin(key);
    };
  });
  export function finish() {
    flush();
  }
  onDestroy(() => {
    clearTimeout(timer);
  });
  async function restore() {
    const chosen = versions.data?.find((v) => v.id === selected),
      body = preview;
    if (!chosen || !body || pending || !editable) return;
    if (!confirm('Restore this revision for everyone? The current version will be saved first.')) return;
    pending = true;
    try {
      const prior = editor.state.doc,
        priorTitle = title;
      await save();
      if (editor.isDestroyed || !editor.isEditable || title !== priorTitle || !prior.eq(editor.state.doc))
        throw Error('Document changed. Review it before restoring.');
      editor.commands.setContent(body.toJSON(), { errorOnInvalidContent: true });
      rename(chosen.title);
      panel = '';
    } catch (e) {
      report(e);
    } finally {
      pending = false;
    }
  }
  function insert(content: JSONContent[]) {
    editor
      .chain()
      .focus()
      .insertContentAt(
        editor.isEmpty ? { from: 0, to: editor.state.doc.content.size } : editor.state.doc.content.size,
        content,
      )
      .run();
    panel = '';
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape') panel = '';
  }}
/>
<button
  aria-label="Table of contents"
  title="Table of contents"
  class:chosen={panel === 'Contents'}
  onclick={() => toggle('Contents')}><ListTree size={17} /></button
>
<button
  aria-label="Page comments"
  title="Page comments"
  class:chosen={panel === 'Comments'}
  onclick={() => toggle('Comments')}
  ><MessagesSquare size={16} />{#if all.some((c) => !c.parent && !c.resolved)}<b
      >{all.filter((c) => !c.parent && !c.resolved).length}</b
    >{/if}</button
>
<button aria-label="Page options" title="Page options" onclick={() => toggle('Options')}
  ><Ellipsis size={18} /></button
>
{#if panel}
  <aside aria-label={panel} class:compact={panel === 'Options'}>
    <header>
      {panel}<button aria-label="Close panel" onclick={() => (panel = '')}><X size={15} /></button>
    </header>
    {#if panel === 'Options'}
      <button
        onclick={() => {
          wide = !wide;
          panel = '';
        }}><Maximize2 size={15} />{wide ? 'Standard width' : 'Full width'}</button
      >
      <button onclick={() => toggle('History')}><History size={15} />Version history</button>
      {#if editable}<button onclick={() => toggle('Templates')}><Files size={15} />Templates</button>{/if}
      <hr />
      <button
        onclick={() => {
          panel = '';
          void exportMarkdown(editor, title).catch(report);
        }}><FileDown size={15} />Export Markdown</button
      >
      <button
        onclick={() => {
          panel = '';
          printPage(editor, title);
        }}><Printer size={15} />Print / Save PDF</button
      >
    {:else if panel === 'Contents'}
      {#each headings as h}
        <button
          class:chosen={active === h.pos}
          style:padding-left={8 + 12 * (h.level - 1) + 'px'}
          onclick={() => {
            const el = editor.view.nodeDOM(h.pos) as HTMLElement;
            const scroller = el?.closest('.page-scroll');
            if (scroller)
              scroller.scrollTop +=
                el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 98;
            active = h.pos;
          }}>{h.label}</button
        >
      {:else}<p>Add headings to navigate this page.</p>{/each}
    {:else if panel === 'Comments'}
      {#if comments.error}<p role="alert">{errorMessage(comments.error)}</p>{/if}
      <button
        onclick={() => {
          showResolved = !showResolved;
          reply = '';
        }}>{showResolved ? 'Show open comments' : 'Show resolved comments'}</button
      >
      {#each roots as c}
        <section id={'thread-' + c.id}>
          {#if c.anchor}<button class="quote" onclick={() => jump(c.anchor)}>{quote(c.anchor)}</button>{/if}
          {#each [c, ...all.filter((r) => r.parent === c.id)] as entry}
            <strong>{person(entry.author)}</strong> <small>{date(entry.at)}</small>
            <p>{entry.body}</p>
          {/each}
          {#if editable}<footer>
              {#if !c.resolved}<button
                  onclick={() => {
                    reply = c.id;
                    selection = '';
                    composer?.focus();
                  }}>Reply</button
                >{/if}
              <button onclick={() => resolve({ thread: c.id, resolved: !c.resolved }).catch(report)}
                >{c.resolved ? 'Reopen' : 'Resolve'}</button
              >
            </footer>{/if}
        </section>
      {:else}<p>
          {showResolved
            ? 'No resolved threads.'
            : 'No open comments. Select text to discuss a passage, or comment on the page.'}
        </p>{/each}
      {#if editable && !showResolved}
        <form
          onsubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {#if selection || reply}<button
              type="button"
              class="quote"
              onclick={() => {
                reply = '';
                selection = '';
              }}
              >{reply
                ? 'Replying to ' + person(all.find((c) => c.id === reply)?.author ?? '')
                : quote(selection)} ×</button
            >{/if}
          <textarea
            bind:this={composer}
            aria-label="Comment"
            rows="3"
            placeholder="Write a comment… @ to mention"
            bind:value={draft}></textarea>
          {#if /@[^\s]*$/.test(draft)}{#each members
              .filter((m) => m.name.toLowerCase().includes(draft.split('@').at(-1)!.toLowerCase()))
              .slice(0, 5) as m}
              <button
                type="button"
                onclick={() => {
                  draft = draft.replace(/@[^\s]*$/, '@' + m.name + ' ');
                  composer?.focus();
                }}>{m.name}</button
              >
            {/each}{/if}
          <button class="primary" disabled={posting || !draft.trim()}
            >{reply ? 'Send reply' : 'Post comment'}</button
          >
        </form>
      {/if}
    {:else if panel === 'History'}
      {#if versions.error}<p role="alert">{errorMessage(versions.error)}</p>{/if}
      {#if editable}<button onclick={() => save().catch(report)}>Save version now</button>{/if}
      {#if selected}
        <button onclick={() => (selected = '')}>← All versions</button>
        {#if preview}
          <p>Changes since this version</p>
          <pre>{#each changes as change}<span class:added={change.added} class:removed={change.removed}
                >{change.value}</span
              >{/each}</pre>
          {#if editable}<button class="primary" disabled={pending} onclick={restore}>Restore version</button
            >{/if}
        {:else if preview === null || version.error}<p>Could not load this version.</p>{:else}<p>
            Loading…
          </p>{/if}
      {:else}
        {#each versions.data ?? [] as v}<button class="version" onclick={() => (selected = v.id)}
            >{v.title || 'Untitled'}<small>{date(v.at)} · {person(v.author)}</small></button
          >
        {:else}<p>Versions are saved as you edit. The latest 30 are kept.</p>{/each}
      {/if}
    {:else if panel === 'Templates'}
      <p>Append a starter layout to this page.</p>
      {#each Object.entries(templates) as [name, items]}<button onclick={() => insert(sections(items))}
          >{name}</button
        >{/each}
      <hr />
      <p>Or reuse the latest saved version of another page.</p>
      <select aria-label="Template page" bind:value={source}
        ><option value="">Choose page…</option>{#each pages.filter((p) => p._id !== page) as p}<option
            value={p._id}>{p.title || 'Untitled'}</option
          >{/each}</select
      >
      {#if source && versions.data?.length === 0}<p>Save a version on that page first.</p>{/if}
      <button disabled={!preview} onclick={() => preview && insert(preview.toJSON().content)}
        >Insert from page</button
      >
    {/if}
  </aside>
{/if}

<style>
  button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-radius: 6px;
    padding: 5px;
    color: var(--muted);
    font-size: 13px;
    text-align: left;
  }
  button:hover,
  .chosen {
    background: var(--hover);
    color: var(--accent-text);
  }
  aside {
    position: absolute;
    top: 100%;
    right: 12px;
    width: min(310px, calc(100% - 24px));
    max-height: calc(100dvh - 180px);
    overflow: auto;
    background: var(--surface);
    border: 1px solid var(--border);
    box-shadow: var(--shadow);
    border-radius: 12px;
    padding: 10px;
    font-size: 13px;
    line-height: 1.45;
    overflow-wrap: anywhere;
    z-index: 10;
  }
  aside.compact {
    width: 218px;
  }
  header,
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  header {
    font-weight: 650;
    color: var(--text);
    padding: 0 4px 6px;
  }
  aside > button,
  form button {
    width: 100%;
    padding: 8px;
    gap: 10px;
    color: var(--text);
  }
  section,
  form {
    padding: 10px 6px;
    border-top: 1px solid var(--border);
  }
  form {
    position: sticky;
    bottom: -10px;
    background: var(--surface);
  }
  p {
    margin: 6px 4px 10px;
    white-space: pre-wrap;
  }
  textarea,
  select {
    width: 100%;
    background: var(--raised);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px;
    color: var(--text);
    font: inherit;
  }
  .primary {
    background: var(--accent);
    color: var(--on-accent);
    justify-content: center;
  }
  .quote {
    border-left: 3px solid var(--accent);
    font-style: italic;
    display: block;
    width: 100%;
    margin-bottom: 6px;
  }
  strong,
  section p {
    color: var(--text);
  }
  .version {
    flex-direction: column;
    align-items: start;
    gap: 2px;
  }
  small {
    color: var(--muted);
  }
  pre {
    white-space: pre-wrap;
    font: inherit;
  }
  .added {
    background: #24a66333;
  }
  .removed {
    background: #ed435333;
    text-decoration: line-through;
  }
  hr {
    border: 0;
    border-top: 1px solid var(--border);
  }
</style>
