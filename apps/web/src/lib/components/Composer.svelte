<script lang="ts">
  import { errorMessage } from '../data/errors';
  import { onDestroy } from 'svelte';
  import { api, useMutation, useQuery, uploadFile, insertAtTop, type MessageView } from '../data';
  import { emoji, expandEmoji } from '../logic/chat';
  import Icon from './Icon.svelte';
  import { workNav } from '../work/ui.svelte';
  import { hasWork } from '../server.svelte';
  let {
    room,
    name,
    dm = false,
    space,
    threadRoot,
    onSent,
    command,
  }: {
    room: string;
    name: string;
    dm?: boolean;
    space: string;
    threadRoot?: string;
    onSent?: () => void;
    command?: (cmd: string) => void;
  } = $props();
  let text = $state(''),
    error = $state(''),
    uploading = $state(false),
    dragOver = $state(false),
    picker = $state(false),
    selected = $state(0),
    // Escape hides suggestions for the text as typed; typing again brings them back.
    dismissed = $state<string | null>(null);
  let attachments = $state<{ id: string; name: string; preview: string; image: boolean }[]>([]);
  let input: HTMLTextAreaElement, fileInput: HTMLInputElement;
  let lastTyping = 0;
  const send = useMutation(api.messages.send),
    startTyping = useMutation(api.typing.start),
    generateUrl = useMutation(api.files.generateUploadUrl);
  const me = useQuery(api.profiles.me);
  const members = useQuery(api.spaces.members, () => (space ? { space } : 'skip'));
  // `[[rel` (spaces allowed) links a page; otherwise the last word may be `@`, `:`, `/` or `#`.
  const pageToken = $derived(hasWork() ? (text.match(/\[\[([^\]\n[]{0,40})$/)?.[0] ?? '') : '');
  const token = $derived(pageToken || (text.match(/(?:^|\s)([@:/#][\w-]*)$/)?.[1] ?? ''));
  // `#` references a task or a page: alone it offers your open tasks and the first pages, `#login` or `#FW-12`
  // searches. `[[` still links pages only.
  const hash = $derived(hasWork() && !!space && token.startsWith('#') ? token.slice(1) : null);
  // Also while typing here, so a pasted page link can read as the page's title.
  let focused = $state(false);
  const pages = useQuery(api.pages.tree, () =>
    (pageToken || hash !== null || focused) && space && hasWork() ? { space } : 'skip',
  );
  const taskHits = useQuery(api.tasks.search, () => (hash ? { space, text: hash } : 'skip'));
  const myTasks = useQuery(api.tasks.mine, () => (hash === '' ? {} : 'skip'));
  const pageLink = (p: { _id: string; title: string; icon?: string }) => ({
    label: p.title || 'Untitled',
    // Brackets in a title would end the markdown link early.
    value: `[${(p.title || 'Untitled').replace(/[[\]]/g, '')}](/s/${space}/p/${p._id}) `,
    detail: 'Page',
    icon: p.icon ?? '📄',
  });
  const hashSuggestions = $derived.by(() => {
    if (hash === null) return [];
    const tasks = (hash ? (taskHits.data ?? []) : (myTasks.data ?? []).filter((t) => t.space === space))
      .slice(0, 5)
      .map((t) => ({
        label: `${t.key} ${t.title}`,
        value: `[${t.key}](/s/${space}/t/${t.key}) `,
        detail: t.statusName,
        icon: '#',
      }));
    const q = hash.toLowerCase();
    const docs = (pages.data ?? [])
      .filter((p) => !q || (p.title || 'Untitled').toLowerCase().includes(q))
      .slice(0, 3)
      .map(pageLink);
    return [...tasks, ...docs];
  });
  /** Arrow keys were used: Enter then picks, even on a bare `#` (where it otherwise sends the message). */
  let navigated = false;
  const suggestions = $derived(
    (dismissed === text
      ? []
      : pageToken
        ? (pages.data ?? [])
            .filter((p) =>
              (p.title || 'Untitled').toLowerCase().includes(pageToken.slice(2).trim().toLowerCase()),
            )
            .map(pageLink)
        : token.startsWith('@')
          ? (members.data ?? [])
              .filter((p) => p.name.toLowerCase().includes(token.slice(1).toLowerCase()))
              .map((p) => ({
                label: p.name,
                value: `@${p.name} `,
                detail: '',
                icon: '@',
              }))
          : token.startsWith(':')
            ? Object.entries(emoji)
                .filter(([key]) => key.includes(token.slice(1)))
                .map(([key, val]) => ({ label: `:${key}:`, value: `${val} `, detail: '', icon: val }))
            : token.startsWith('#')
              ? hashSuggestions
              : token.startsWith('/')
                ? [
                    { label: '/task', value: '/task ', detail: 'Create a task', icon: '✓' },
                    { label: '/call', value: '/call', detail: 'Start or join the call', icon: '↗' },
                    { label: '/share', value: '/share', detail: 'Share your screen', icon: '↗' },
                    { label: '/status', value: '/status', detail: 'Set your status', icon: '◉' },
                    { label: '/shrug', value: '¯\\_(ツ)_/¯ ', detail: 'Insert a shrug', icon: '¯' },
                  ].filter((s) => s.label.includes(token))
                : []
    ).slice(0, 8),
  );
  function choose(i: number) {
    const s = suggestions[i];
    if (s) {
      text = text.slice(0, text.length - token.length) + s.value;
      selected = 0;
      input.focus();
    }
  }
  /** A pasted link to a task or page (from "Copy link") reads as its key or title, not a long URL. The server
   *  makes the same chip either way. */
  function shortLink(pasted: string) {
    const m = pasted.trim().match(/^(?:https?:\/\/[^/\s]+)?(\/s\/[^/\s]+\/(t|p)\/([^/?#\s]+))\/?$/);
    if (!m) return null;
    const [, path, kind, id] = m;
    if (kind === 't') return /^[A-Z][A-Z0-9]*-\d+$/.test(id) ? `[${id}](${path}) ` : null;
    const title = (pages.data ?? []).find((p) => p._id === id)?.title || 'Page';
    return `[${title.replace(/[[\]]/g, '')}](${path}) `;
  }
  function insertText(value: string) {
    const start = input.selectionStart ?? text.length,
      end = input.selectionEnd ?? text.length;
    text = text.slice(0, start) + value + text.slice(end);
    const at = start + value.length;
    queueMicrotask(() => input.setSelectionRange(at, at));
    changed();
  }
  function changed() {
    selected = 0;
    navigated = false;
    if (Date.now() - lastTyping > 2000 && text.trim()) {
      lastTyping = Date.now();
      void startTyping({ room }).catch(() => {});
    }
  }
  async function submit() {
    if (uploading || (!text.trim() && !attachments.length)) return;
    error = '';
    if (/^\/(call|share|status)$/.test(text.trim())) {
      command?.(text.trim().slice(1));
      text = '';
      return;
    }
    const task = text.match(/^\/task(?:\s+([\s\S]*))?$/);
    if (task) {
      const title = task[1]?.trim();
      if (!hasWork()) {
        error = 'This server doesn’t have tasks yet.';
        return;
      }
      if (!title) {
        error = 'Add a title after /task, like “/task Fix the login”.';
        return;
      }
      try {
        const made = await workNav.createTask(room, title);
        text = `Created [${made.key}](/s/${space}/t/${made.key})`;
      } catch (e) {
        error = errorMessage(e);
        return;
      }
    }
    const body = expandEmoji(text),
      files = attachments;
    text = '';
    attachments = [];
    const optimistic: MessageView = {
      _id: `optimistic:${crypto.randomUUID()}`,
      _creationTime: Date.now(),
      room,
      author: me.data ?? { user: 'you', name: 'You', color: '#b9a2e7' },
      body,
      threadRoot,
      replyCount: 0,
      reactions: [],
      attachments: files.map((f) => ({
        id: f.id,
        name: f.name,
        url: f.preview,
        size: 0,
        contentType: f.image ? 'image/png' : 'application/octet-stream',
      })),
      deleted: false,
    };
    const mutate = send.withOptimisticUpdate((store, args) => {
      if (args.threadRoot) {
        const current = store.getQuery(api.messages.thread, { root: args.threadRoot });
        if (current)
          store.setQuery(
            api.messages.thread,
            { root: args.threadRoot },
            {
              ...current,
              root: { ...current.root, replyCount: current.root.replyCount + 1 },
              replies: [...current.replies, optimistic],
            },
          );
      } else
        insertAtTop({
          paginatedQuery: api.messages.list,
          argsToMatch: { room: args.room },
          localQueryStore: store,
          item: optimistic,
        });
    });
    try {
      await mutate({ room, body, threadRoot, attachments: files.map((f) => f.id) });
      files.forEach((file) => URL.revokeObjectURL(file.preview));
      onSent?.();
    } catch (e) {
      text = body;
      attachments = files;
      error = errorMessage(e);
    }
    input.focus();
  }
  async function attach(files: FileList | File[]) {
    error = '';
    if (attachments.length + files.length > 10) {
      error = 'Up to 10 files per message, please.';
      return;
    }
    uploading = true;
    try {
      for (const f of Array.from(files)) {
        if (f.size > 20 * 1024 * 1024) throw new Error('Choose files smaller than 20 MB.');
        const url = await generateUrl();
        const id = await uploadFile(url, f);
        attachments.push({
          id,
          name: f.name,
          preview: URL.createObjectURL(f),
          image: f.type.startsWith('image/'),
        });
      }
    } catch (e) {
      error = errorMessage(e);
    } finally {
      uploading = false;
    }
  }
  function removeAttachment(i: number) {
    URL.revokeObjectURL(attachments[i].preview);
    attachments.splice(i, 1);
  }
  onDestroy(() => attachments.forEach((a) => URL.revokeObjectURL(a.preview)));
  function format(before: string, after = before) {
    const start = input.selectionStart,
      end = input.selectionEnd;
    text = text.slice(0, start) + before + text.slice(start, end) + after + text.slice(end);
    input.focus();
    requestAnimationFrame(() => input.setSelectionRange(start + before.length, end + before.length));
  }
  function keydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && ['b', 'i'].includes(e.key)) {
      e.preventDefault();
      format(e.key === 'b' ? '**' : '*');
      return;
    }
    if (suggestions.length && ['ArrowUp', 'ArrowDown', 'Tab'].includes(e.key)) {
      e.preventDefault();
      if (e.key === 'Tab') choose(selected);
      else {
        navigated = true;
        selected = (selected + (e.key === 'ArrowUp' ? -1 : 1) + suggestions.length) % suggestions.length;
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      // A bare `#` and Enter is just text being sent, unless you picked something with the arrows.
      if (suggestions.length && !text.startsWith('/') && (token !== '#' || navigated)) choose(selected);
      else void submit();
    }
    if (e.key === 'Escape' && (picker || suggestions.length)) {
      // Close the popover only; don't let Escape also close the thread or panel around us.
      e.preventDefault();
      e.stopPropagation();
      picker = false;
      dismissed = text;
    }
  }
</script>

<div class="composer-wrap">
  <div
    class="composer"
    class:drag-over={dragOver}
    role="group"
    aria-label="Message composer"
    ondragover={(e) => {
      e.preventDefault();
      dragOver = true;
    }}
    ondragleave={() => (dragOver = false)}
    ondrop={(e) => {
      e.preventDefault();
      dragOver = false;
      if (e.dataTransfer?.files) void attach(e.dataTransfer.files);
    }}
  >
    {#if suggestions.length}<div class="autocomplete" role="listbox" aria-label="Suggestions">
        {#each suggestions.slice(0, 8) as s, i}<button
            class:chosen={selected === i}
            role="option"
            aria-selected={selected === i}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => choose(i)}
            ><span class="suggestion-icon">{s.icon}</span><strong>{s.label}</strong>{#if s.detail}<small
                >{s.detail}</small
              >{/if}{#if selected === i}<kbd>Tab</kbd>{/if}</button
          >{/each}
      </div>{/if}
    {#if picker}<div class="emoji-picker composer-emoji" role="group" aria-label="Insert emoji">
        {#each Object.values(emoji) as em}<button
            aria-label={`Insert ${em}`}
            onclick={() => {
              text += em;
              picker = false;
              input.focus();
            }}>{em}</button
          >{/each}
      </div>{/if}
    {#if attachments.length}<div class="upload-previews">
        {#each attachments as f, i}<div>
            {#if f.image}<img src={f.preview} alt={f.name} />{:else}<Icon name="file" />{/if}<span
              >{f.name}</span
            ><button aria-label={`Remove ${f.name}`} onclick={() => removeAttachment(i)}
              ><Icon name="close" size={14} /></button
            >
          </div>{/each}
      </div>{/if}
    <textarea
      bind:this={input}
      bind:value={text}
      aria-label={threadRoot ? 'Reply to thread' : `Message ${name}`}
      placeholder={threadRoot ? 'Reply…' : dm ? `Message ${name}` : `Message #${name}`}
      maxlength="4000"
      rows="2"
      oninput={changed}
      onkeydown={keydown}
      onfocus={() => (focused = true)}
      onblur={() => (focused = false)}
      onpaste={(e) => {
        if (e.clipboardData?.files.length) {
          e.preventDefault();
          void attach(e.clipboardData.files);
          return;
        }
        const link = shortLink(e.clipboardData?.getData('text/plain') ?? '');
        if (link) {
          e.preventDefault();
          insertText(link);
        }
      }}></textarea>
    <div class="composer-toolbar">
      <div>
        <button class="icon-button" aria-label="Attach files" onclick={() => fileInput.click()}
          ><Icon name="plus" size={19} /></button
        ><span class="toolbar-line"></span><button
          class="icon-button"
          aria-label="Bold"
          onclick={() => format('**')}><Icon name="bold" size={16} /></button
        ><button class="icon-button" aria-label="Italic" onclick={() => format('*')}
          ><Icon name="italic" size={16} /></button
        ><button class="icon-button" aria-label="Insert code" onclick={() => format('`')}
          ><Icon name="code" size={17} /></button
        ><button class="icon-button" aria-label="Insert emoji" onclick={() => (picker = !picker)}
          ><Icon name="smile" size={18} /></button
        ><button
          class="icon-button"
          aria-label="Mention someone"
          onclick={() => {
            text += ' @';
            input.focus();
          }}>@</button
        >{#if hasWork() && space}<button
            class="icon-button"
            aria-label="Reference a task or page"
            title="Reference a task or page (#)"
            onclick={() => {
              text += text && !/\s$/.test(text) ? ' #' : '#';
              input.focus();
            }}>#</button
          >{/if}
      </div>
      <button
        class="send-button"
        disabled={uploading || (!text.trim() && !attachments.length)}
        aria-label="Send message"
        onclick={submit}
        >{#if uploading}Uploading…{:else}<Icon name="arrowUp" size={18} />{/if}</button
      >
    </div>
    <input
      type="file"
      multiple
      hidden
      bind:this={fileInput}
      onchange={() => {
        if (fileInput.files) void attach(fileInput.files);
        fileInput.value = '';
      }}
    />
  </div>
  <div class="composer-hint">
    <span><kbd>Enter</kbd> send · <kbd>Shift Enter</kbd> new line</span><span
      >**bold** · *italic* · `code` · @mention{#if hasWork() && space}&nbsp;· #task or page{/if}</span
    >
  </div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</div>
