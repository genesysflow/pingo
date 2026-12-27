<script lang="ts">
  // A page, Notion style: cover, icon, breadcrumbs, a toolbar-free editor with `/`, `#` and `[[` menus, a hover
  // block handle (drag, turn into, convert to task) and a bubble menu on selection. Metadata comes from
  // `pages.*`; the content is a Yjs document over /live (demo mode keeps it in memory).
  // With `description` it's a task's description inside the task panel: only the editor, compact.
  import { getAllContexts, onDestroy, onMount, untrack } from 'svelte';
  import DocTools from './DocTools.svelte';
  import TableTools from './TableTools.svelte';
  import TableEdges from './TableEdges.svelte';
  import { embedUrl } from './rich-utils';
  import { Link2, MessageSquare, Highlighter, Palette } from '@lucide/svelte';
  import Icon from '../components/Icon.svelte';
  import { api, errorMessage, isDemo, useMutation, useQuery, type TaskLink } from '../data';
  import { backend } from '../data/hooks.svelte';
  import { serverOrigin } from '../desktop/bridge';
  import { coverStyle, coverNames, pageIcons, pageWork } from './pages';
  import { copyWorkLink, workNav, workUi } from './ui.svelte';
  import { TextSelection } from '@tiptap/pm/state';
  import type { ChainedCommands } from '@tiptap/core';
  import type { LiveStatus, MenuState, PageEditor } from './editor.svelte';
  import { uploadPageFile, type PageFile } from './files';

  /** A task's description: the task's board (where new tasks from it go), its room (where `[[` pages go,
   *  since a description has no subpages), and whether to take the focus at once. */
  type Description = { board: string; room?: string; focus?: boolean };
  let { space, id, description }: { space: string; id: string; description?: Description } = $props();
  const info = useQuery(api.pages.get, () => ({ page: id }));
  const page = $derived(info.data);
  const tree = useQuery(api.pages.tree, () => ({ space }));
  const byId = $derived(new Map((tree.data ?? []).map((p) => [p._id, p])));
  const trail = $derived.by(() => {
    const out = [];
    for (
      let p = page ? (byId.get(page._id) ?? page) : undefined;
      p && out.length < 32;
      p = p.parent ? byId.get(p.parent) : undefined
    )
      out.unshift(p);
    return out;
  });
  const backlinks = useQuery(api.docs.backlinks, () => (description ? 'skip' : { page: id }));
  const members = useQuery(api.spaces.members, () => ({ space }));
  const rooms = useQuery(api.rooms.list, () => ({ space }));
  const me = useQuery(api.profiles.me);
  const boards = useQuery(api.boards.list, () => ({ space }));
  const author = $derived(members.data?.find((m) => m.user === page?.createdBy));
  const roomName = (room?: string) => rooms.data?.find((r) => r._id === room)?.name;

  const update = useMutation(api.pages.update),
    create = useMutation(api.pages.create),
    remove = useMutation(api.pages.remove),
    connect = useMutation(api.docs.connect),
    createTask = useMutation(api.tasks.create),
    createBoard = useMutation(api.boards.create),
    generateUploadUrl = useMutation(api.files.generateUploadUrl);

  // Task chips, all in one subscription: the editor reports which tasks the document shows.
  let taskIds = $state<string[]>([]);
  const chips = useQuery(api.tasks.chips, () => (taskIds.length ? { tasks: taskIds } : 'skip'));
  const chipMap = $derived(new Map((chips.data ?? []).map((c: TaskLink) => [c.task, c])));

  let host = $state<HTMLDivElement>(),
    wrap = $state<HTMLDivElement>(),
    titleInput = $state<HTMLTextAreaElement>();
  let ed = $state.raw<PageEditor | null>(null),
    loadError = $state(''),
    status = $state<LiveStatus>('connecting'),
    notice = $state('');
  let menu = $state<MenuState | null>(null),
    selected = $state(0),
    navigated = false;
  let bubble = $state<{ left: number; top: number } | null>(null);
  let tools = $state<DocTools>(),
    panel = $state(''),
    wide = $state(false);
  let popup = $state<'' | 'link' | 'formula' | 'embed' | 'caption'>(''),
    input = $state(''),
    inputError = $state('');
  let field = $state<HTMLInputElement>(),
    palette = $state<'' | 'highlight' | 'color'>('');
  let image = $state(false),
    range = $state({ from: 0, to: 0 });
  let dialogAt = $state({ left: 0, top: 0 });
  const colors = ['#ffe28a', '#a7e8ba', '#9bd7ff', '#e1baff', '#ffb9bc'];
  function openInput(kind: typeof popup, value = '') {
    if (!ed) return;
    const { from, to } = ed.editor.state.selection;
    range = { from, to };
    const box = ed.editor.view.coordsAtPos(from);
    dialogAt = {
      left: Math.max(8, Math.min(innerWidth - 346, box.left)),
      top: Math.max(8, Math.min(innerHeight - 140, box.bottom + 8)),
    };
    popup = kind;
    input = value;
    inputError = '';
    bubble = null;
    requestAnimationFrame(() => field?.select());
  }
  function applyInput() {
    if (!ed || !editable) return;
    const e = ed.editor,
      v = input.trim();
    if (
      range.to > e.state.doc.content.size ||
      e.state.selection.from !== range.from ||
      e.state.selection.to !== range.to
    )
      return (inputError = 'Selection changed. Reselect the content to edit.');
    if (popup === 'link' && v && !/^(https?:\/\/|mailto:|\/[^/]|#)/i.test(v))
      return (inputError = 'Use https://, http:// or mailto: for links.');
    if (popup === 'embed' && !embedUrl(v))
      return (inputError = 'Use a YouTube, Vimeo, Figma or Google Docs URL.');
    if (popup === 'formula' && !v) return (inputError = 'Enter a LaTeX expression.');
    const c = e.chain().focus();
    if (popup === 'caption') c.updateAttributes('image', { caption: v });
    else if (popup === 'formula') c.insertContentAt(range, { type: 'formula', attrs: { source: v } });
    else if (popup === 'embed') c.insertContentAt(range, { type: 'externalEmbed', attrs: { url: v } });
    else if (popup === 'link') {
      c.setTextSelection(range).extendMarkRange('link');
      if (!v) c.unsetLink();
      else if (range.from === range.to && !e.isActive('link'))
        c.insertContent({ type: 'text', text: v, marks: [{ type: 'link', attrs: { href: v } }] });
      else c.setLink({ href: v });
    }
    c.run();
    popup = '';
  }
  function intercept(event: MouseEvent) {
    if (!ed || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('.page-prose a:not(.page-file-download)');
    const math = event.target.closest<HTMLElement>('.inline-formula');
    if (!link && !math) return;
    if (link?.closest('.external-embed')) return;
    if (link) event.preventDefault();
    const e = ed.editor;
    if (math && editable) {
      const pos = e.view.posAtDOM(
        math.parentNode!,
        Array.prototype.indexOf.call(math.parentNode!.childNodes, math),
      );
      e.commands.setNodeSelection(pos);
      openInput('formula', e.getAttributes('formula').source);
      return;
    }
    if (link) {
      e.commands.setTextSelection(e.view.posAtDOM(link, 0));
      openInput('link', link.getAttribute('href') || '');
    }
  }
  let inTable = $state(false);
  let handle = $state<{ pos: number; top: number } | null>(null),
    blockMenu = $state<{ pos: number; top: number; kind: string } | null>(null);
  let iconMenu = $state(false);
  const editable = $derived(
    !!page?.canEdit && status !== 'readonly' && status !== 'gone' && status !== 'denied',
  );

  // The title saves after a pause (and on blur, Enter or leaving): one write per word, not per key.
  let title = $state(''),
    titleDirty = false,
    titleTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    if (page && !titleDirty) title = page.title;
  });
  function editTitle(value: string) {
    if (!titleDirty && title) tools?.beforeRename();
    title = value.replace(/\n/g, ' ');
    titleDirty = true;
    clearTimeout(titleTimer);
    titleTimer = setTimeout(saveTitle, 700);
  }
  function saveTitle() {
    clearTimeout(titleTimer);
    if (!titleDirty) return;
    titleDirty = false;
    if (page && title !== page.title) update({ page: id, title }).catch((e) => (notice = errorMessage(e)));
  }
  onDestroy(saveTitle);

  const say = (e: unknown) => (notice = errorMessage(e));
  let copied = $state(false);
  async function copyLink() {
    try {
      await copyWorkLink(serverOrigin(), space, { page: id });
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch (e) {
      say(e);
    }
  }
  /** Files on their way up; they join the page as blocks once stored, so nobody else ever sees a half-made one. */
  let uploading = $state(0);
  let filePicker = $state<HTMLInputElement>();
  let pickAt: number | undefined;
  const MAX_FILES = 10;
  async function addFiles(files: File[], at?: number) {
    if (files.length > MAX_FILES)
      say(`Add up to ${MAX_FILES} files at a time; the first ${MAX_FILES} are coming.`);
    const stored: PageFile[] = [];
    uploading += Math.min(files.length, MAX_FILES);
    for (const f of files.slice(0, MAX_FILES)) {
      try {
        stored.push(await uploadPageFile(f, f.name, () => generateUploadUrl()));
      } catch (e) {
        say(e);
      } finally {
        uploading--;
      }
    }
    ed?.insertFiles(stored, at);
  }
  function pickFiles(s: MenuState, images: boolean) {
    ed!.replace(s).run();
    pickAt = ed!.editor.state.selection.from;
    filePicker!.accept = images ? 'image/*' : '';
    filePicker!.click();
  }
  const patch = (fields: { icon?: string; cover?: string }) => update({ page: id, ...fields }).catch(say);

  /** Where a new task goes from a page: its room's board, else the board last open, else the first. */
  /** The board this page made, until the boards list catches up with it. */
  let madeBoard: string | undefined;
  async function targetBoard() {
    const list = boards.data;
    if (!list) throw new Error('Boards are still loading. Try again in a moment.');
    return (
      description?.board ??
      (page?.room ? list.find((b) => b.room === page.room)?._id : undefined) ??
      list.find((b) => b._id === workUi.lastBoard)?._id ??
      list[0]?._id ??
      (madeBoard ??= await createBoard({ space, name: 'Tasks', icon: '✅' }))
    );
  }
  const targetBoardName = $derived(
    (description ? boards.data?.find((b) => b._id === description.board)?.name : undefined) ??
      (page?.room ? boards.data?.find((b) => b.room === page.room) : undefined)?.name ??
      boards.data?.find((b) => b._id === workUi.lastBoard)?.name ??
      boards.data?.[0]?.name ??
      'a new board',
  );
  /** Task creations run one at a time so a converted checklist gets keys in document order (and a missing board
   *  is made once, not once per item). */
  let taskQueue: Promise<unknown> = Promise.resolve();
  /** Puts a chip in now and makes the task meanwhile; the chip turns real (or back into text) when it's done. */
  function taskChip(title: string) {
    const pending = pageWork.pendingId(title);
    taskQueue = taskQueue
      .then(() => targetBoard())
      .then((board) => createTask({ board, title: title.slice(0, 200) }))
      .then((t) => ed?.patchRef(pending, { id: t.id, label: t.key }))
      .catch((e) => {
        ed?.patchRef(pending, null, title);
        say(e);
      });
    return pending;
  }
  function pageChip(title: string, go = false) {
    const pending = pageWork.pendingId(title);
    void create(description ? { space, room: description.room, title } : { space, parent: id, title })
      .then((made) => {
        ed?.patchRef(pending, { id: made, label: '' });
        if (go) workNav.go({ kind: 'page', id: made });
      })
      .catch((e) => {
        ed?.patchRef(pending, null, title);
        say(e);
      });
    return pending;
  }

  type Item = {
    key: string;
    label: string;
    hint?: string;
    glyph: string;
    words?: string;
    run: (s: MenuState) => void;
  };
  // Row and column edits act on the cell the cursor is in.
  const tableActions: [string, string, (c: ChainedCommands) => ChainedCommands, string?][] = [
    ['+ Row', 'Add a row below', (c) => c.addRowAfter()],
    ['+ Column', 'Add a column to the right', (c) => c.addColumnAfter()],
    ['− Row', 'Delete this row', (c) => c.deleteRow()],
    ['− Column', 'Delete this column', (c) => c.deleteColumn()],
    ['Header row', 'Turn the header row on or off', (c) => c.toggleHeaderRow()],
    ['Delete table', 'Delete the table', (c) => c.deleteTable(), 'danger'],
  ];
  const textKinds = [
    ['text', 'Text', '¶', 'paragraph plain'],
    ['h1', 'Heading 1', 'H1', 'title big'],
    ['h2', 'Heading 2', 'H2', 'subtitle'],
    ['h3', 'Heading 3', 'H3', 'small'],
    ['h4', 'Heading 4', 'H4', 'subsection'],
    ['bullet', 'Bulleted list', '•', 'ul unordered'],
    ['numbered', 'Numbered list', '1.', 'ol ordered'],
    ['todo', 'To-do list', '☐', 'checkbox checklist task'],
    ['toggle', 'Toggle list', '▸', 'details collapse'],
    ['quote', 'Quote', '❝', 'blockquote'],
    ['callout', 'Callout', '💡', 'note info'],
  ] as const;

  function slashItems(): Item[] {
    const turn = (kind: string) => (s: MenuState) => {
      const c = ed!.replace(s);
      if (kind === 'text') c.setParagraph();
      else if (kind === 'h1' || kind === 'h2' || kind === 'h3' || kind === 'h4')
        c.setHeading({ level: Number(kind[1]) as 1 | 2 | 3 | 4 });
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
        key: 'diagram',
        label: 'Mermaid diagram',
        glyph: '◇',
        words: 'chart flowchart',
        run: (s) => ed!.replace(s).setCodeBlock({ language: 'mermaid' }).run(),
      },
      {
        key: 'math',
        label: 'Math block',
        glyph: '∑',
        words: 'latex equation',
        run: (s) => ed!.replace(s).setCodeBlock({ language: 'latex' }).run(),
      },
      {
        key: 'formula',
        label: 'Inline formula',
        glyph: 'π',
        words: 'latex equation',
        run: (s) => {
          ed!.replace(s).run();
          openInput('formula');
        },
      },
      {
        key: 'embed',
        label: 'Embed',
        glyph: '↗',
        words: 'youtube figma vimeo google docs',
        run: (s) => {
          ed!.replace(s).run();
          openInput('embed');
        },
      },
      {
        key: 'table',
        label: 'Table',
        glyph: '▦',
        words: 'grid rows columns spreadsheet',
        run: (s) => ed!.replace(s).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
      },
      {
        key: 'image',
        label: 'Image',
        hint: 'Upload an image',
        glyph: '🖼',
        words: 'picture photo screenshot upload',
        run: (s) => pickFiles(s, true),
      },
      {
        key: 'file',
        label: 'File',
        hint: 'Upload a file',
        glyph: '📎',
        words: 'attachment upload document pdf',
        run: (s) => pickFiles(s, false),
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
        hint: description ? 'A new page in Docs' : 'A new page inside this one',
        glyph: '📄',
        words: 'subpage doc',
        run: (s) => ed!.insertPage(s, pageChip('', true), ''),
      },
      {
        key: 'link',
        label: 'Link to page',
        hint: 'Mention another page',
        glyph: '↗',
        words: 'mention ref',
        run: (s) => ed!.replace(s).insertContent('[[').run(),
      },
      ...(boards.data ?? []).map((b) => ({
        key: `board-${b._id}`,
        label: `Board: ${b.name || 'Untitled board'}`,
        hint: 'Live board view',
        glyph: b.icon,
        words: 'kanban database view',
        run: (s: MenuState) => ed!.insertBoard(s, b._id, b.name),
      })),
      {
        key: 'new-board',
        label: 'New board',
        hint: 'Create a board here',
        glyph: '＋',
        words: 'kanban database',
        run: (s) => {
          const name = page?.title ? `${page.title} board` : 'New board';
          ed!.replace(s).run();
          createBoard({ space, name, room: page?.room })
            .then((board) =>
              ed?.editor
                .chain()
                .focus()
                .insertContent([
                  { type: 'boardEmbed', attrs: { id: board, label: name } },
                  { type: 'paragraph' },
                ])
                .run(),
            )
            .catch(say);
        },
      },
    ];
  }
  const taskQuery = $derived(menu?.kind === 'task' ? menu.query.trim() : '');
  const foundTasks = useQuery(api.tasks.search, () => (taskQuery ? { space, text: taskQuery } : 'skip'));
  const items = $derived.by((): Item[] => {
    if (!menu || !ed) return [];
    const q = menu.query.toLowerCase();
    if (menu.kind === 'slash')
      return slashItems().filter((i) => `${i.label} ${i.key} ${i.words ?? ''}`.toLowerCase().includes(q));
    if (menu.kind === 'task')
      return [
        ...(foundTasks.data ?? []).slice(0, 8).map((t) => ({
          key: t._id,
          label: `${t.key} ${t.title}`,
          hint: t.statusName,
          glyph: '☑',
          run: (s: MenuState) => ed!.insertTask(s, t._id, t.key),
        })),
        ...(menu.query.trim()
          ? [
              {
                key: 'create',
                label: `Create task “${menu.query}”`,
                hint: `in ${targetBoardName}`,
                glyph: '＋',
                run: (s: MenuState) => ed!.insertTask(s, taskChip(s.query.replace(/-/g, ' ')), ''),
              },
            ]
          : []),
      ];
    if (menu.kind === 'person')
      return (members.data ?? [])
        .filter((m) => m.name.toLowerCase().includes(q))
        .slice(0, 8)
        .map((m) => ({
          key: m.user,
          label: m.name,
          glyph: '@',
          run: (s: MenuState) => ed!.insertMention(s, m.user, m.name),
        }));
    return [
      ...(tree.data ?? [])
        .filter((p) => p._id !== id && (p.title || 'Untitled').toLowerCase().includes(q))
        .slice(0, 8)
        .map((p) => ({
          key: p._id,
          label: p.title || 'Untitled',
          glyph: p.icon ?? '📄',
          run: (s: MenuState) => ed!.insertPage(s, p._id, ''),
        })),
      ...(menu.query.trim()
        ? [
            {
              key: 'create',
              label: `New page “${menu.query}”`,
              hint: 'inside this page',
              glyph: '＋',
              run: (s: MenuState) => ed!.insertPage(s, pageChip(s.query), ''),
            },
          ]
        : []),
    ];
  });
  const menuTitle: Record<MenuState['kind'], string> = {
    slash: 'Blocks',
    task: 'Tasks',
    page: 'Link to page',
    person: 'People',
  };
  const menuAt = $derived.by(() => {
    if (!menu || !ed || !wrap) return null;
    const c = ed.coords(menu.from),
      box = wrap.getBoundingClientRect();
    const left = c.left - box.left;
    // In the narrow task panel the menu stays inside the panel instead of running off its edge.
    return {
      left: description ? Math.max(0, Math.min(left, box.width - 280)) : left,
      top: c.bottom - box.top + 6,
    };
  });

  // In the task panel the menu can open near the panel's bottom edge: scroll it into view.
  let menuEl = $state<HTMLDivElement>();
  $effect(() => {
    if (description && menuEl && menuAt) menuEl.scrollIntoView({ block: 'nearest' });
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

  const context = getAllContexts();
  /** Where the body should take focus once it can (it may still be loading or syncing). A soft request (on
   *  opening) gives way if the user has meanwhile started typing somewhere else. */
  let focusWanted: { where: 'start' | 'end'; soft: boolean } | null = null;
  // The editor starts once both its (lazy) module and its element exist. Either can come first: the element
  // appears with the page's metadata, and a cached module can resolve before that.
  let editorModule = $state.raw<typeof import('./editor.svelte') | null>(null);
  onMount(() => {
    import('./editor.svelte').then((m) => (editorModule = m)).catch((e) => (loadError = String(e)));
  });
  $effect(() => {
    if (!editorModule || !host || ed) return;
    const { startPageEditor } = editorModule;
    const element = host;
    untrack(() => {
      const origin = serverOrigin().replace(/^http/, 'ws');
      ed = startPageEditor({
        element,
        page: id,
        source: isDemo
          ? { kind: 'local', initial: backend.work?.initial[id] }
          : { kind: 'live', url: `${origin}/live`, ticket: () => connect({ page: id }) },
        seed: pageWork.takeSeed(id),
        links: pageWork.takeLinks(id),
        user: { name: me.data?.name ?? 'Someone', color: me.data?.color ?? '#8064cc' },
        context,
        chips: { task: (t) => chipMap.get(t), page: (p) => byId.get(p) },
        onTasks: (ids) => (taskIds = ids),
        onContent: isDemo
          ? (refs, text) => {
              if (!backend.work) return;
              backend.work.pageRefs[id] = refs;
              backend.work.pageText[id] = text;
            }
          : undefined,
        onStatus: (s) => (status = s),
        onMenu,
        onMenuKey,
        onBubble: (at) => {
          bubble = at;
          if (!at) palette = '';
        },
        onTable: (active) => (inTable = active),
        onFiles: (files, at) => void addFiles(files, at),
      });
      ed.editor.on('selectionUpdate', ({ editor }) => {
        image = editor.isActive('image');
      });
      if (focusWanted) focusBody(focusWanted.where, focusWanted.soft);
    });
  });
  // First focus, once the page is known (it may arrive after mount): an untitled page asks for its title,
  // anything else for its body. Never steal focus from the title while someone is still typing it.
  let placed = false;
  $effect(() => {
    if (placed || !page) return;
    if (description) {
      // A description opens quietly inside the task panel, unless someone just asked to write one.
      placed = true;
      if (description.focus) focusBody('end');
      return;
    }
    if (!titleInput) return;
    placed = true;
    if (!page.title && page.canEdit) titleInput.focus();
    else focusBody('end', true);
  });
  // The profile may arrive after the editor started: keep the name on this user's caret current.
  $effect(() => {
    if (ed && me.data) ed.editor.commands.updateUser?.({ name: me.data.name, color: me.data.color });
  });
  onDestroy(() => {
    tools?.finish();
    ed?.destroy();
  });
  /** The body takes focus once the server has said this user may write (at once in demo mode). */
  function focusBody(where: 'start' | 'end', soft = false) {
    // Editable only after the first sync, not merely once the ticket allows writing.
    if (!ed?.editor.isEditable) focusWanted = { where, soft };
    else if (!soft || !typing()) ed.editor.commands.focus(where);
  }
  const typing = () => {
    const a = document.activeElement;
    return a instanceof HTMLElement && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  };
  $effect(() => {
    // `status` first: `focusWanted` isn't reactive, so reading it first would leave the effect untracked.
    if (status === 'live' && ed && focusWanted) {
      const { where, soft } = focusWanted;
      focusWanted = null;
      if (!soft || !typing()) ed.editor.commands.focus(where);
    }
  });
  // The title grows to fit its lines. Its width changes too (panels, window, the web font arriving), and a
  // long title wraps differently then, so it measures again on every resize, not only on edits.
  const fitTitle = () => {
    if (!titleInput) return;
    titleInput.style.height = 'auto';
    titleInput.style.height = `${titleInput.scrollHeight}px`;
  };
  $effect(() => {
    void title;
    fitTitle();
  });
  $effect(() => {
    if (!titleInput) return;
    let width = titleInput.clientWidth;
    const watch = new ResizeObserver(() => {
      if (titleInput && titleInput.clientWidth !== width) {
        width = titleInput.clientWidth;
        fitTitle();
      }
    });
    watch.observe(titleInput);
    void document.fonts?.ready.then(fitTitle);
    return () => watch.disconnect();
  });

  function hover(e: MouseEvent) {
    if (!ed || !wrap || blockMenu || menu || !editable) return;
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
  async function removePage() {
    try {
      await remove({ page: id });
      const parent = page?.parent;
      workNav.go(
        parent ? { kind: 'page', id: parent } : page?.room ? { kind: 'docs', room: page.room } : null,
      );
    } catch (e) {
      say(e);
    }
  }
  // A description opened on its own (a search hit, a notice, a link) shows as its task instead.
  $effect(() => {
    const task = page?.task;
    if (task && !description)
      untrack(() => {
        workNav.go(null);
        workUi.peek = task;
      });
  });
  const statusText: Partial<Record<LiveStatus, string>> = {
    connecting: 'Connecting…',
    offline: 'Offline: your changes will sync when the connection is back',
    readonly: 'View only',
  };
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape') {
      popup = '';
      palette = '';
    }
    if (e.key === 'Escape' && (blockMenu || iconMenu)) {
      blockMenu = null;
      iconMenu = false;
    }
  }}
/>
{#snippet bubbleBar()}
  {#if bubble && ed && editable}<div
      class="bubble"
      style:left="{Math.max(Math.min(innerWidth / 2, 179), Math.min(innerWidth - 179, bubble.left))}px"
      style:top="{Math.max(6, bubble.top - 44)}px"
      role="toolbar"
      aria-label="Format"
    >
      {#each [['bold', 'B', 'Bold'], ['italic', 'I', 'Italic'], ['underline', 'U', 'Underline'], ['strike', 'S', 'Strikethrough'], ['code', '<>', 'Code']] as [mark, glyph, label]}<button
          aria-label={label}
          class:active={ed.editor.isActive(mark)}
          onmousedown={(e) => {
            e.preventDefault();
            ed!.editor.chain().focus().toggleMark(mark).run();
          }}>{glyph}</button
        >{/each}
      <button
        aria-label="Link"
        title="Link"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => openInput('link', ed!.editor.getAttributes('link').href || '')}
        ><Link2 size={15} /></button
      >
      <button
        aria-label="Highlight"
        title="Highlight"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => (palette = palette === 'highlight' ? '' : 'highlight')}
        ><Highlighter size={15} /></button
      >
      <button
        aria-label="Text color"
        title="Text color"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => (palette = palette === 'color' ? '' : 'color')}><Palette size={15} /></button
      >
      {#if palette}<div class="swatches">
          {#each palette === 'highlight' ? colors : ['#b46108', '#138455', '#1974be', '#9754c6', '#c83a48'] as color}
            <button
              aria-label={palette + ' ' + color}
              style:background={color}
              onmousedown={(e) => e.preventDefault()}
              onclick={() => {
                const c = ed!.editor.chain().focus();
                if (palette === 'highlight') c.setHighlight({ color });
                else c.setColor(color);
                c.run();
                palette = '';
              }}
            ></button>
          {/each}
          <button
            onmousedown={(e) => e.preventDefault()}
            onclick={() => {
              const c = ed!.editor.chain().focus();
              if (palette === 'highlight') c.unsetHighlight();
              else c.unsetColor();
              c.run();
              palette = '';
            }}>Reset</button
          >
        </div>{/if}
      {#if !description}<button
          aria-label="Comment on selection"
          title="Comment"
          onmousedown={(e) => e.preventDefault()}
          onclick={() => {
            tools?.startComment();
            bubble = null;
          }}><MessageSquare size={15} /></button
        >{/if}
      <span class="sep"></span><button
        aria-label="Turn into task"
        onmousedown={(e) => {
          e.preventDefault();
          const { from, to } = ed!.editor.state.selection;
          const text = ed!.editor.state.doc.textBetween(from, to, ' ').trim();
          if (!text) return;
          ed!.editor
            .chain()
            .focus()
            .insertContentAt({ from, to }, { type: 'taskRef', attrs: { id: taskChip(text), label: '' } })
            .run();
        }}>☑ Task</button
      >
    </div>{/if}
{/snippet}
{#snippet editorBody()}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    onkeydown={(e) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'k' &&
        editable &&
        ed?.editor.isFocused &&
        ed.editor.state.selection instanceof TextSelection &&
        !ed.editor.state.selection.empty
      ) {
        e.stopPropagation();
        e.preventDefault();
        openInput('link', ed.editor.getAttributes('link').href || '');
      }
    }}
    onclick={intercept}
    class="page-editor"
    bind:this={wrap}
    onmousemove={hover}
    onmouseleave={() => !blockMenu && (handle = null)}
  >
    <div bind:this={host}></div>
    {#if ed && editable}<TableEdges editor={ed.editor} />{/if}
    <input
      bind:this={filePicker}
      class="sr-only"
      type="file"
      multiple
      tabindex="-1"
      aria-hidden="true"
      onchange={(e) => {
        const input = e.currentTarget;
        void addFiles([...(input.files ?? [])], pickAt);
        input.value = '';
      }}
    />
    {#if uploading}<p class="upload-status muted" role="status">
        Uploading {uploading} file{uploading === 1 ? '' : 's'}…
      </p>{/if}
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
    {#if image && ed && editable}<div class="table-bar" role="toolbar" aria-label="Image">
        {#each ['left', 'center', 'right'] as align}<button
            onclick={() => ed!.editor.chain().focus().updateAttributes('image', { align }).run()}
            >Align {align}</button
          >{/each}
        {#each [25, 50, 75, 100] as width}<button
            onclick={() => ed!.editor.chain().focus().updateAttributes('image', { width }).run()}
            >{width}%</button
          >{/each}
        <button onclick={() => openInput('caption', ed!.editor.getAttributes('image').caption)}
          >Caption</button
        >
      </div>{/if}
    {#if inTable && ed}<div class="table-bar" role="toolbar" aria-label="Table">
        {#if editable}{#each tableActions as [label, title, command, cls]}<button
              {title}
              aria-label={title}
              class={cls}
              onmousedown={(e) => e.preventDefault()}
              onclick={() => command(ed!.editor.chain().focus()).run()}>{label}</button
            >{/each}{/if}
        <TableTools editor={ed.editor} {editable} />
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
              blockAction((pos) => ed!.convertToTasks(pos, (title) => ({ id: taskChip(title), label: '' })))}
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
        bind:this={menuEl}
        style:left="{menuAt.left}px"
        style:top="{menuAt.top}px"
        role="listbox"
        aria-label={menu.kind === 'page' ? 'Pages' : menuTitle[menu.kind]}
      >
        <p class="menu-title">{menuTitle[menu.kind]}</p>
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
{/snippet}
{#if description && (status === 'gone' || status === 'denied' || (info.error && !page))}<p
    class="muted description-gone"
  >
    {status === 'denied' ? "You can't open this description anymore." : 'This description is gone.'}
  </p>
{:else if description && page}<div class="page-description">
    {#if statusText[status]}<p class="live-status" role="status">{statusText[status]}</p>{/if}
    {#if notice}<p class="error" role="alert">{notice}</p>{/if}
    {@render editorBody()}
  </div>
  {@render bubbleBar()}
{:else if status === 'gone' || (info.error && !page)}<div class="empty-state">
    <h2>This page was removed</h2>
    <p>It's gone from the tree, along with the pages inside it.</p>
  </div>
{:else if status === 'denied'}<div class="empty-state">
    <h2>You can't open this page anymore</h2>
    <p>Its access changed. Ask its creator if you still need it.</p>
  </div>
{:else if page}<div class="page-scroll">
    <nav class="crumbs" aria-label="Breadcrumbs">
      {#each trail as p, i (p._id)}{#if i}<span class="sep">/</span>{/if}<button
          aria-current={p._id === id ? 'page' : undefined}
          onclick={() => workNav.go({ kind: 'page', id: p._id })}
          >{p.icon ?? '📄'} {p.title || 'Untitled'}</button
        >{/each}
      <span class="crumb-actions">
        {#if statusText[status]}<span class="live-status" role="status">{statusText[status]}</span>{/if}
        {#if ed}<DocTools
            bind:this={tools}
            editor={ed.editor}
            page={id}
            {title}
            {editable}
            members={members.data ?? []}
            pages={tree.data ?? []}
            bind:wide
            bind:panel
            rename={editTitle}
            report={say}
          />{/if}
        <button
          class="copy-link"
          aria-label={copied ? 'Link copied' : 'Copy link to this page'}
          title={copied ? 'Copied: paste it in any chat' : 'Copy link (paste it in chat)'}
          onclick={copyLink}
          ><Icon name={copied ? 'check' : 'link'} size={14} />{copied ? 'Copied' : 'Copy link'}</button
        >
      </span>
    </nav>
    {#if page.cover}<div class="page-cover" style:background={coverStyle(page.cover)}>
        {#if page.canEdit}<div class="cover-actions">
            <button
              class="button small"
              onclick={() =>
                patch({ cover: coverNames[(coverNames.indexOf(page.cover!) + 1) % coverNames.length] })}
              >Change cover</button
            ><button class="button small" onclick={() => patch({ cover: '' })}>Remove</button>
          </div>{/if}
      </div>{/if}
    <div
      class="page-column"
      class:wide
      class:with-panel={panel !== '' && panel !== 'Options'}
      class:has-cover={!!page.cover}
    >
      <div class="page-head">
        {#if page.icon}<div class="icon-wrap">
            <button
              class="page-icon"
              aria-label="Change page icon"
              disabled={!page.canEdit}
              onclick={() => (iconMenu = !iconMenu)}>{page.icon}</button
            >
          </div>{/if}
        {#if page.canEdit}<div class="head-actions">
            {#if !page.icon}<button onclick={() => (iconMenu = !iconMenu)}>☺ Add icon</button>{/if}
            {#if !page.cover}<button
                onclick={() => patch({ cover: coverNames[id.length % coverNames.length] })}
                >▭ Add cover</button
              >{/if}
            {#if page.canManage}<button class="danger" onclick={removePage}>✕ Delete page</button>{/if}
          </div>{/if}
        {#if iconMenu}<div class="icon-menu" role="group" aria-label="Page icons">
            {#each pageIcons as icon}<button
                onclick={() => {
                  patch({ icon });
                  iconMenu = false;
                }}>{icon}</button
              >{/each}<button
              class="remove"
              onclick={() => {
                patch({ icon: '' });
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
          value={title}
          readonly={!page.canEdit}
          oninput={(e) => editTitle(e.currentTarget.value)}
          onblur={saveTitle}
          onkeydown={(e) => {
            if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) {
              e.preventDefault();
              saveTitle();
              // The editor loads lazily and may still be syncing; it takes focus as soon as it can.
              focusBody('start');
            }
          }}></textarea>
        <p class="page-meta">
          Created by {author?.name ?? 'someone'}
          {#if page.room}· <button class="text-link" onclick={() => workNav.room(page.room!)}
              >#{roomName(page.room) ?? 'room'}</button
            >{/if}
        </p>
        {#if backlinks.data?.length}<div class="backlinks" aria-label="Linked from">
            <span>Linked from</span>
            {#each backlinks.data as p (p._id)}<button onclick={() => workNav.go({ kind: 'page', id: p._id })}
                >{p.icon ?? '📄'} {p.title || 'Untitled'}</button
              >{/each}
          </div>{/if}
        {#if notice}<p class="error" role="alert">{notice}</p>{/if}
      </div>
      {@render editorBody()}
    </div>
  </div>
  {@render bubbleBar()}
{:else}<p class="muted loading">Loading page…</p>{/if}

{#if popup}
  <form
    class="doc-input"
    style:left={dialogAt.left + 'px'}
    style:top={dialogAt.top + 'px'}
    onsubmit={(e) => {
      e.preventDefault();
      applyInput();
    }}
  >
    <input
      bind:this={field}
      aria-label={popup}
      readonly={!editable}
      bind:value={input}
      placeholder={popup === 'formula'
        ? 'LaTeX expression'
        : popup === 'caption'
          ? 'Image caption'
          : 'https://…'}
    />
    {#if popup === 'link' && /^(https?:\/\/|mailto:|\/[^/]|#)/i.test(input)}<a
        href={input}
        target="_blank"
        rel="noopener noreferrer">Open ↗</a
      >{/if}
    {#if editable}<button class="button small">Apply</button>{/if}
    {#if popup === 'link' && editable}<button
        type="button"
        onclick={() => {
          input = '';
          applyInput();
        }}>Unlink</button
      >{/if}
    <button type="button" onclick={() => (popup = '')}>Cancel</button>
    {#if inputError}<span class="error">{inputError}</span>{/if}
  </form>
{/if}

<style>
  .page-column.wide {
    max-width: none;
  }
  .page-scroll {
    container-type: inline-size;
    overscroll-behavior: contain;
  }
  @container (min-width:880px) {
    .page-column.with-panel {
      margin-right: 325px;
    }
  }
  .page-editor :global(.page-prose :is(h1, h2, h3, h4, h5, h6)) {
    scroll-margin-top: 100px;
    line-height: 1.28;
    letter-spacing: -0.025em;
  }
  .page-editor :global(.page-prose h4) {
    font-size: 17px;
  }
  .page-editor :global(.comment-anchor) {
    background: color-mix(in srgb, #ffcb37 25%, transparent);
    border-bottom: 2px solid #d59d20;
    cursor: pointer;
  }
  .page-editor :global(.page-prose .filtered-row) {
    display: none;
  }
  .page-editor :global(.page-prose .table-wide) {
    margin-inline: -40px;
  }
  .page-editor :global(.page-prose .table-wide table) {
    width: 100% !important;
  }
  .page-editor :global(.page-prose mark) {
    color: #211d16;
    border-radius: 3px;
  }
  .page-editor :global(.page-image img) {
    width: 100%;
    object-fit: contain;
  }
  .page-editor :global(figcaption) {
    text-align: center;
    font-size: 13px;
    color: var(--muted);
    padding: 6px;
  }
  .page-editor :global(.code-block),
  .page-editor :global(.external-embed) {
    background: var(--raised);
    border: 1px solid var(--border);
    border-radius: 10px;
    margin: 16px 0;
    overflow: hidden;
  }
  .page-editor :global(.code-tools),
  .page-editor :global(.external-embed) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    color: var(--muted);
    font-size: 13px;
  }
  .page-editor :global(.external-embed) {
    flex-wrap: wrap;
  }
  .page-editor :global(.external-embed iframe) {
    width: 100%;
    aspect-ratio: 16/9;
    border: none;
  }
  .page-editor :global(.code-tools select) {
    background: var(--raised);
    color: inherit;
    border: 0;
  }
  .page-editor :global(.code-block pre) {
    margin: 0;
    white-space: pre;
    overflow: auto;
  }
  .page-editor :global(.code-preview:not([hidden])) {
    background: white;
    color: #282828;
    text-align: center;
    padding: 16px;
    overflow: auto;
  }
  .page-editor :global(.code-preview img) {
    max-width: 100%;
  }
  .page-editor :global(.inline-formula) {
    cursor: pointer;
  }
  .page-editor :global(.hljs-keyword),
  .page-editor :global(.hljs-selector-tag) {
    color: light-dark(#9848b5, #d592ff);
  }
  .page-editor :global(.hljs-string),
  .page-editor :global(.hljs-attr) {
    color: light-dark(#067c55, #85d3a6);
  }
  .page-editor :global(.hljs-title),
  .page-editor :global(.hljs-number),
  .page-editor :global(.hljs-built_in) {
    color: light-dark(#216fc0, #8ccaff);
  }
  .page-editor :global(.hljs-comment) {
    color: var(--muted);
    font-style: italic;
  }
  .doc-input,
  .swatches {
    position: fixed;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    max-width: calc(100vw - 16px);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px;
    box-shadow: var(--shadow);
    z-index: 90;
    font-size: 13px;
  }
  .doc-input {
    width: 338px;
  }
  .doc-input input {
    width: 100%;
    background: var(--raised);
    color: var(--text);
    padding: 7px;
    border-radius: 6px;
    border: 1px solid var(--border);
  }
  .swatches {
    position: absolute;
    top: 100%;
    left: 0;
  }
  .bubble button {
    display: inline-grid;
    place-items: center;
  }
  :global(.docs-print) {
    display: none;
  }
  @media print {
    :global(body:has(.docs-print) > :not(.docs-print)) {
      display: none !important;
    }
    :global(html:has(.docs-print)),
    :global(body:has(.docs-print)) {
      overflow: visible !important;
      height: auto !important;
      display: block !important;
      background: white !important;
      color: black !important;
    }
    :global(.docs-print) {
      display: block !important;
      max-width: none !important;
      padding: 0 !important;
    }
    :global(.docs-print .page-editor) {
      margin-top: 10px;
    }
    :global(.docs-print tr) {
      break-inside: avoid;
    }
  }

  /* A task's description, inside the task panel: room on the left for the block grip only. */
  .page-description {
    position: relative;
    padding: 0 18px 0 40px;
  }
  .page-description .live-status {
    margin: 0 0 4px;
  }
  .page-description .page-editor {
    margin-top: 0;
    font-size: 14.5px;
    line-height: 1.6;
  }
  .page-description .page-editor :global(.page-prose) {
    min-height: 72px;
    padding-bottom: 12px;
  }
  .page-description .page-editor :global(.page-prose h1) {
    font-size: 22px;
  }
  .page-description .page-editor :global(.page-prose h2:not(.column-head)) {
    font-size: 18px;
  }
  .page-description .page-editor :global(.page-prose h3) {
    font-size: 16px;
  }
  .page-description .block-handle {
    padding-right: 4px;
  }
  .page-description .block-handle button:first-child {
    display: none;
  }
  .page-description .block-menu {
    left: -28px;
  }
  .description-gone {
    padding: 0 18px;
    font-size: 13px;
  }
  .crumb-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .copy-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 12.5px;
    color: var(--faint);
  }
  .copy-link:hover {
    background: var(--hover);
    color: var(--text);
  }
  .live-status {
    margin-left: auto;
    font-size: 12px;
    color: var(--faint);
  }
  .head-actions .danger:hover {
    color: var(--danger, #c0392b);
  }
  .loading {
    padding: 32px;
  }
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
  /* Grows with the pane so big screens aren't mostly margin; the cap keeps lines readable. */
  .page-column {
    max-width: clamp(760px, 80cqi, 1200px);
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
  /* Tables: hairline grid, header row tinted, wide tables scroll sideways rather than widen the page. */
  .page-editor :global(.tableWrapper) {
    overflow-x: auto;
    margin: 12px 0;
  }
  .page-editor :global(.page-prose table) {
    border-collapse: collapse;
    table-layout: fixed;
    width: 100%;
    margin: 0;
    font-size: 15px;
    line-height: 1.5;
  }
  .page-editor :global(.page-prose :is(td, th)) {
    position: relative;
    box-sizing: border-box;
    min-width: 60px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    vertical-align: top;
    text-align: left;
  }
  .page-editor :global(.page-prose th) {
    background: var(--raised);
    font-weight: 600;
    color: var(--muted);
  }
  .page-editor :global(.page-prose :is(td, th) > *) {
    margin: 0;
  }
  .page-editor :global(.page-prose :is(td, th) > * + *) {
    margin-top: 4px;
  }
  .page-editor :global(.page-prose .selectedCell::after) {
    content: '';
    position: absolute;
    inset: 0;
    background: var(--tint);
    pointer-events: none;
    z-index: 2;
  }
  .page-editor :global(.page-prose .column-resize-handle) {
    position: absolute;
    top: 0;
    bottom: 0;
    right: -2px;
    width: 4px;
    background: var(--accent);
    pointer-events: none;
    z-index: 3;
  }
  .page-editor :global(.page-prose.resize-cursor) {
    cursor: col-resize;
  }
  .table-bar {
    position: sticky;
    bottom: 12px;
    margin: 12px auto 0;
    width: fit-content;
    max-width: 100%;
    flex-wrap: wrap;
    z-index: 6;
    display: flex;
    gap: 1px;
    padding: 3px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    box-shadow: var(--shadow);
  }
  .table-bar button {
    height: 26px;
    padding: 0 8px;
    border-radius: 5px;
    font-size: 12.5px;
    color: var(--muted);
    white-space: nowrap;
  }
  .table-bar button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .table-bar .danger:hover {
    background: var(--danger-tint);
    color: var(--danger);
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
  .page-editor :global(.page-image) {
    margin: 10px 0;
    border-radius: 8px;
  }
  .page-editor :global(.page-image img) {
    display: block;
    max-width: 100%;
    max-height: 70vh;
    border-radius: 8px;
    background: var(--raised);
  }
  .page-editor :global(.page-file) {
    display: flex;
    align-items: center;
    gap: 12px;
    max-width: 480px;
    margin: 8px 0;
    padding: 10px 14px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--raised);
  }
  .page-editor :global(.page-file-icon) {
    font-size: 20px;
  }
  .page-editor :global(.page-file-text) {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }
  .page-editor :global(.page-file-name) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .page-editor :global(.page-file-size) {
    color: var(--muted);
  }
  .page-editor :global(.page-file-download) {
    color: var(--accent-text);
    font-weight: 500;
  }
  .page-editor :global(.ProseMirror-selectednode.page-image img),
  .page-editor :global(.ProseMirror-selectednode.page-file) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .upload-status {
    margin: 8px 0 0;
    font-size: 13px;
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
  .page-editor :global(.mention-chip) {
    padding: 0 3px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    font-weight: 500;
  }
  .page-editor :global(.ProseMirror-selectednode.mention-chip) {
    outline: 2px solid var(--accent);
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
    /* Keep the gap inside the editor’s hover area on the way to either button. */
    right: 100%;
    padding-right: 5px;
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
