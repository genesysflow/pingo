// The page editor: TipTap on a Yjs document, synced over /live with the server (docs/API.md, "Live documents"),
// or in demo mode kept in memory (one doc per page, so leaving a page and coming back keeps its text).
// Notion-style pieces live here: the `/`, `#` and `[[` menus (a plugin that keeps focus in the editor),
// block operations for the drag handle, and live embeds for tasks, pages and boards.
import { Editor, Node, getSchema, mergeAttributes, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { WebsocketProvider } from 'y-websocket';
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TablePlus, richExtensions } from './rich';
import { TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { columnResizing, columnResizingPluginKey } from '@tiptap/pm/tables';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { mount, unmount } from 'svelte';
import * as Y from 'yjs';
import Board from './Board.svelte';
import type { LiveTicket, PageSummary, TaskLink } from '../data';
import { PENDING, pendingTitles } from './pages';
import { fileUrl, showsInline, type PageFile } from './files';
import { formatBytes } from '../logic/chat';
import { workNav, workUi } from './ui.svelte';

/** Demo mode only: there's no server to keep documents, so they live here for the session. */
const localDocs = new Map<string, Y.Doc>();

/** What chips show, read reactively: the page's batched `tasks.chips` and the space's page tree. */
export interface ChipSource {
  task(id: string): TaskLink | undefined;
  page(id: string): PageSummary | undefined;
}

// Embeds. Each stores a `label`, which becomes part of the page's search text (pingo-live `text.rs`), so it
// holds only what any reader may see: a task's key, nothing for a page. What you see re-renders from
// `ChipSource`, so a board move or a rename shows up in every page at once.

function live(render: () => void) {
  return $effect.root(() => {
    $effect(render);
  });
}

function el(tag: string, cls: string, text = '') {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

function refNode(
  name: 'taskRef' | 'pageRef',
  tag: string,
  view: (id: string, dom: HTMLButtonElement) => () => void,
) {
  return Node.create({
    name,
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        id: { default: null, parseHTML: (e) => e.getAttribute('data-id') },
        label: { default: '', parseHTML: (e) => e.getAttribute('data-label') ?? '' },
      };
    },
    parseHTML() {
      return [{ tag: `span[${tag}]` }];
    },
    renderHTML({ node }) {
      return [
        'span',
        mergeAttributes({ [tag]: '', 'data-id': node.attrs.id, 'data-label': node.attrs.label }),
        node.attrs.label,
      ];
    },
    renderText({ node }) {
      return node.attrs.label;
    },
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement('button');
        dom.type = 'button';
        dom.contentEditable = 'false';
        return { dom, destroy: view(node.attrs.id as string, dom) };
      };
    },
  });
}

const taskRef = (chips: ChipSource) =>
  refNode('taskRef', 'data-task-ref', (id, dom) => {
    dom.className = 'task-chip';
    dom.addEventListener('click', () => {
      if (!id.startsWith(PENDING)) workUi.peek = id;
    });
    return live(() => {
      if (id.startsWith(PENDING)) {
        dom.replaceChildren(el('span', 'task-chip-title', `${pendingTitles.get(id) ?? 'New task'}…`));
        return;
      }
      const t = chips.task(id);
      if (!t || t.private) {
        dom.replaceChildren(el('span', 'task-chip-title', t ? 'Private task' : 'Task'));
        dom.setAttribute('aria-label', t ? 'Private task' : 'Task');
        return;
      }
      const done = t.category === 'done' || t.category === 'canceled';
      dom.replaceChildren(
        el('span', `task-chip-box${done ? ' done' : ''}`, done ? '✓' : ''),
        el('span', 'task-chip-key', t.key ?? ''),
        el('span', 'task-chip-title', t.title ?? ''),
        el('span', `task-chip-status c-${t.category}`, t.statusName ?? ''),
      );
      dom.setAttribute('aria-label', `${t.key} ${t.title}, ${t.statusName}`);
    });
  });

const pageRef = (chips: ChipSource) =>
  refNode('pageRef', 'data-page-ref', (id, dom) => {
    dom.className = 'page-chip';
    dom.addEventListener('click', () => {
      if (!id.startsWith(PENDING)) workNav.go({ kind: 'page', id });
    });
    return live(() => {
      const pending = id.startsWith(PENDING);
      const p = pending ? undefined : chips.page(id);
      const title = pending
        ? `${pendingTitles.get(id) || 'New page'}…`
        : p
          ? p.title || 'Untitled'
          : 'Private or deleted page';
      dom.replaceChildren(
        el('span', 'page-chip-icon', p?.icon ?? '📄'),
        el('span', 'page-chip-title', title),
      );
      dom.setAttribute('aria-label', `Page ${title}`);
    });
  });

/** `@Name`: the server indexes the id (`u:` refs) and notifies the person the first time it's saved. */
const mention = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      id: { default: null, parseHTML: (e) => e.getAttribute('data-id') },
      label: { default: '', parseHTML: (e) => e.getAttribute('data-label') ?? '' },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-mention]' }];
  },
  renderHTML({ node }) {
    return [
      'span',
      mergeAttributes({
        'data-mention': '',
        class: 'mention-chip',
        'data-id': node.attrs.id,
        'data-label': node.attrs.label,
      }),
      `@${node.attrs.label}`,
    ];
  },
  renderText({ node }) {
    return `@${node.attrs.label}`;
  },
});

/** A live board inside a page: the real Board component, so drag, peek and quick-add all work here. It needs
 *  the page's Svelte context (the RxFerrix client lives there). */
const boardEmbed = (context: Map<unknown, unknown>) =>
  Node.create({
    name: 'boardEmbed',
    group: 'block',
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        id: { default: null, parseHTML: (e) => e.getAttribute('data-id') },
        label: { default: '', parseHTML: (e) => e.getAttribute('data-label') ?? '' },
      };
    },
    parseHTML() {
      return [{ tag: 'span[data-board-ref]' }, { tag: 'div[data-board-ref]' }];
    },
    renderHTML({ node }) {
      return [
        'div',
        { 'data-board-ref': '', 'data-id': node.attrs.id, 'data-label': node.attrs.label },
        node.attrs.label,
      ];
    },
    renderText({ node }) {
      return node.attrs.label;
    },
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement('div');
        dom.className = 'board-embed';
        dom.contentEditable = 'false';
        const app = mount(Board, {
          target: dom,
          props: { id: node.attrs.id as string, embedded: true },
          context,
        });
        return {
          dom,
          // The board handles its own pointer and keyboard events; ProseMirror stays out of it.
          stopEvent: () => true,
          ignoreMutation: () => true,
          destroy: () => void unmount(app),
        };
      };
    },
  });

const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return { emoji: { default: '💡', parseHTML: (e) => e.getAttribute('data-emoji') ?? '💡' } };
  },
  parseHTML() {
    return [{ tag: 'div[data-callout]' }];
  },
  renderHTML({ node }) {
    return [
      'div',
      { 'data-callout': '', 'data-emoji': node.attrs.emoji, class: 'callout' },
      ['span', { class: 'callout-emoji', contenteditable: 'false' }, node.attrs.emoji],
      ['div', { class: 'callout-body' }, 0],
    ];
  },
});

// The inline menus. The trigger text stays in the document while you type (so `# ` still becomes a
// heading and Escape leaves plain text); choosing an item replaces it.

export type MenuKind = 'slash' | 'task' | 'page' | 'person';
export interface MenuState {
  kind: MenuKind;
  query: string;
  from: number;
  to: number;
}
const menuKey = new PluginKey<{ dismissed: number | null }>('pingoMenu');

function detect(view: EditorView): MenuState | null {
  const { selection } = view.state;
  if (!selection.empty || !(selection instanceof TextSelection)) return null;
  const head = selection.$from;
  if (!head.parent.isTextblock || head.parent.type.name === 'codeBlock') return null;
  const before = head.parent.textBetween(0, head.parentOffset, undefined, '\uFFFC');
  const m = before.match(/(?:^|\s)(\[\[([^\]\n]{0,40})|\/([\w-]{0,20})|#([\w-]{0,30})|@([\w.-]{0,30}))$/);
  if (!m) return null;
  const from = head.pos - m[1].length;
  if (menuKey.getState(view.state)?.dismissed === from) return null;
  const kind: MenuKind = m[1].startsWith('[[')
    ? 'page'
    : m[1][0] === '/'
      ? 'slash'
      : m[1][0] === '@'
        ? 'person'
        : 'task';
  return { kind, query: m[2] ?? m[3] ?? m[4] ?? m[5] ?? '', from, to: head.pos };
}

function menuPlugin(
  onState: (s: MenuState | null) => void,
  onKey: (e: KeyboardEvent, s: MenuState) => boolean,
) {
  // Every change recomputes the menu one microtask later. Removing a page fires blur (and
  // TipTap's focus transaction) mid-teardown, where Svelte forbids state writes.
  let queued = false;
  const refresh = (view: EditorView) => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!view.isDestroyed) onState(view.hasFocus() ? detect(view) : null);
    });
  };
  return new Plugin<{ dismissed: number | null }>({
    key: menuKey,
    state: {
      init: () => ({ dismissed: null }),
      apply(tr, v) {
        const meta = tr.getMeta(menuKey);
        if (meta !== undefined) return { dismissed: meta as number | null };
        return { dismissed: v.dismissed === null ? null : tr.mapping.map(v.dismissed) };
      },
    },
    view: () => ({ update: refresh }),
    props: {
      handleKeyDown(view, e) {
        const s = detect(view);
        return s ? onKey(e, s) : false;
      },
      handleDOMEvents: {
        blur: (view) => (refresh(view), false),
        focus: (view) => (refresh(view), false),
      },
    },
  });
}

/** `connecting` until the first sync, then `live` or `readonly`; `offline` while reconnecting; `gone` when the
 *  page was removed and `denied` when access was lost (both final). Demo mode is always `live`. */
export type LiveStatus = 'connecting' | 'live' | 'readonly' | 'offline' | 'gone' | 'denied';

/** An attribute kept as `data-<name>` in HTML, so copying between pages keeps it and nothing else matches. */
const dataAttr = (name: string, fallback: unknown = '') => ({
  default: fallback,
  parseHTML: (e: HTMLElement) => {
    const v = e.getAttribute(`data-${name}`);
    return v === null ? fallback : typeof fallback === 'number' ? Number(v) || fallback : v;
  },
  renderHTML: (a: Record<string, unknown>) => ({ [`data-${name}`]: a[name] }),
});
/** Clicks inside a file block's controls are the control's, not the editor's. */
const ownEvents = (dom: HTMLElement) => (e: Event) =>
  e.target instanceof HTMLElement && e.target !== dom && !!e.target.closest('a, button');

/** An image block: a stored file shown inline. Only this app's own markup parses into one, so pasted web
 *  images (external or `data:` URLs) never end up in a page. */
const imageBlock = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      file: dataAttr('file'),
      name: dataAttr('name'),
      alt: dataAttr('alt'),
      caption: dataAttr('caption'),
      width: dataAttr('width', 100),
      align: dataAttr('align', 'center'),
      size: dataAttr('size', 0),
    };
  },
  parseHTML() {
    return [{ tag: 'figure[data-page-image]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['figure', mergeAttributes({ 'data-page-image': '' }, HTMLAttributes)];
  },
  renderText({ node }) {
    return node.attrs.alt || node.attrs.name;
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('figure');
      dom.className = 'page-image';
      dom.contentEditable = 'false';
      const img = document.createElement('img');
      const caption = document.createElement('figcaption');
      img.loading = 'lazy';
      img.draggable = false;
      const show = (n: PMNode) => {
        img.src = fileUrl(n.attrs.file);
        img.alt = n.attrs.alt || n.attrs.name;
        dom.title = n.attrs.name;
        dom.style.width = Math.max(15, Math.min(100, Number(n.attrs.width) || 100)) + '%';
        dom.style.marginLeft = n.attrs.align === 'left' ? '0' : 'auto';
        dom.style.marginRight = n.attrs.align === 'right' ? '0' : 'auto';
        caption.textContent = n.attrs.caption;
        caption.hidden = !n.attrs.caption;
      };
      show(node);
      dom.append(img, caption);
      return {
        dom,
        update: (n: PMNode) => (n.type.name === 'image' ? (show(n), true) : false),
      };
    };
  },
});

/** A file block: a stored file as a card with its name, size and a download link. */
const fileBlock = Node.create({
  name: 'file',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      file: dataAttr('file'),
      name: dataAttr('name'),
      size: dataAttr('size', 0),
      type: dataAttr('type'),
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-page-file]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-page-file': '' }, HTMLAttributes)];
  },
  renderText({ node }) {
    return node.attrs.name;
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('div');
      dom.className = 'page-file';
      dom.contentEditable = 'false';
      const icon = el('span', 'page-file-icon', '📎');
      const name = el('strong', 'page-file-name', '');
      const size = el('small', 'page-file-size', '');
      const link = document.createElement('a');
      link.className = 'page-file-download';
      link.textContent = 'Download';
      link.rel = 'noreferrer';
      const show = (n: PMNode) => {
        name.textContent = n.attrs.name || 'File';
        size.textContent = n.attrs.size ? formatBytes(n.attrs.size) : '';
        link.href = fileUrl(n.attrs.file);
        link.download = n.attrs.name || 'file';
        link.setAttribute('aria-label', `Download ${n.attrs.name || 'file'}`);
      };
      show(node);
      const text = el('span', 'page-file-text', '');
      text.append(name, size);
      dom.append(icon, text, link);
      return {
        dom,
        update: (n: PMNode) => (n.type.name === 'file' ? (show(n), true) : false),
        stopEvent: ownEvents(dom),
      };
    };
  },
});

/** Everything that shapes a page's document (nodes and marks), shared by the editor and by importers, so an
 *  imported document always fits the schema the editor opens it with. */
function documentExtensions(chips: ChipSource, context: Map<unknown, unknown>) {
  return [
    ...richExtensions,
    StarterKit.configure({ codeBlock: false, undoRedo: false, link: { openOnClick: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Details.configure({ persist: true, HTMLAttributes: { class: 'toggle' } }),
    DetailsSummary,
    DetailsContent,
    Callout,
    // Column widths dragged in the editor are stored on the cells, so every reader sees the same layout.
    TablePlus.configure({ resizable: true, cellMinWidth: 60, HTMLAttributes: { class: 'page-table' } }),
    TableRow,
    TableHeader,
    TableCell,
    taskRef(chips),
    pageRef(chips),
    mention,
    boardEmbed(context),
    imageBlock,
    fileBlock,
  ];
}
/** The page schema without an editor. Node views are never built from it, so the chips need no data source. */
export function pageSchema() {
  return getSchema(documentExtensions({} as ChipSource, new Map()));
}

export interface PageEditorOptions {
  element: HTMLElement;
  page: string;
  /** The server over /live (`ticket` is asked before every connect), or in demo mode a local doc. */
  source:
    | { kind: 'live'; url: string; ticket: () => Promise<LiveTicket> }
    | { kind: 'local'; initial?: string | JSONContent };
  /** HTML for a page this client just created (meeting notes): used once, if the doc is still empty after sync. */
  seed?: string;
  /** Page links to append once synced: subpages made from the tree while this page wasn't open. */
  links?: string[];
  user: { name: string; color: string };
  /** The page component's Svelte context, for embeds that mount components. */
  context: Map<unknown, unknown>;
  chips: ChipSource;
  /** The task ids the document shows chips for, whenever they change. */
  onTasks: (ids: string[]) => void;
  /** Demo mode: what the document points at and its text, as the server would extract them. */
  onContent?: (refs: string[], text: string) => void;
  onStatus: (s: LiveStatus) => void;
  onMenu: (s: MenuState | null) => void;
  /** Return true when the open menu handled the key. */
  onMenuKey: (e: KeyboardEvent, s: MenuState) => boolean;
  onBubble: (at: { left: number; top: number } | null) => void;
  onTable?: (active: boolean) => void;
  /** Files pasted or dropped into the page, and where. */
  onFiles?: (files: File[], at: number) => void;
}

const isGone = (e: unknown) => /no longer exists|not_found/i.test(String((e as Error)?.message ?? e));

export function startPageEditor(o: PageEditorOptions) {
  const local = o.source.kind === 'local';
  let doc = local ? localDocs.get(o.page) : undefined;
  if (!doc) {
    doc = new Y.Doc();
    if (local) localDocs.set(o.page, doc);
  }
  const provider =
    o.source.kind === 'live'
      ? new WebsocketProvider(o.source.url, o.page, doc, { connect: false, disableBc: true })
      : null;
  let lastTasks = '',
    settled = false,
    stopped = false,
    attempts = 0,
    writable = false;
  const scan = (editor: Editor) => {
    const tasks: string[] = [];
    const refs: string[] = [];
    editor.state.doc.descendants((n) => {
      const id = n.attrs.id as string | undefined;
      if (!id || id.startsWith(PENDING)) return;
      const key =
        n.type.name === 'taskRef'
          ? `t:${id}`
          : n.type.name === 'pageRef'
            ? `p:${id}`
            : n.type.name === 'boardEmbed'
              ? `b:${id}`
              : n.type.name === 'mention'
                ? `u:${id}`
                : '';
      if (key && !refs.includes(key)) refs.push(key);
      if (n.type.name === 'taskRef' && !tasks.includes(id)) tasks.push(id);
    });
    const joined = tasks.join(',');
    if (joined !== lastTasks) {
      lastTasks = joined;
      o.onTasks(tasks);
    }
    o.onContent?.(refs, editor.getText({ blockSeparator: '\n' }));
  };
  const bubble = (editor: Editor) => {
    const { selection } = editor.state;
    if (
      selection.empty ||
      !(selection instanceof TextSelection) ||
      editor.isActive('codeBlock') ||
      !editor.isFocused
    )
      return o.onBubble(null);
    const a = editor.view.coordsAtPos(selection.from),
      b = editor.view.coordsAtPos(selection.to);
    o.onBubble({ left: (a.left + b.left) / 2, top: Math.min(a.top, b.top) });
  };
  const editor = new Editor({
    element: o.element,
    // Nothing is editable until the server says this user may write.
    editable: local,
    extensions: [
      ...documentExtensions(o.chips, o.context),
      Placeholder.configure({
        includeChildren: true,
        placeholder: ({ node }) =>
          node.type.name === 'heading'
            ? `Heading ${node.attrs.level}`
            : node.type.name === 'detailsSummary'
              ? 'Toggle'
              : "Type '/' for commands, '#' for a task",
      }),
      Collaboration.configure({ document: doc }),
      ...(provider ? [CollaborationCaret.configure({ provider, user: o.user })] : []),
    ],
    editorProps: {
      attributes: { 'aria-label': 'Page content', class: 'page-prose' },
      // Files pasted or dropped in go up first and come in as image or file blocks once stored.
      handlePaste: (view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!files.length || !view.editable || !o.onFiles) return false;
        o.onFiles(files, view.state.selection.from);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (moved || !files.length || !view.editable || !o.onFiles) return false;
        event.preventDefault();
        o.onFiles(
          files,
          view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from,
        );
        return true;
      },
    },
    onCreate: ({ editor }) => {
      // First in line, so an open menu sees Enter and arrows before the editor's own keymaps.
      editor.registerPlugin(menuPlugin(o.onMenu, o.onMenuKey), (plugin, plugins) => [plugin, ...plugins]);
      if (local) {
        if (doc.getXmlFragment('default').length === 0 && o.source.kind === 'local' && o.source.initial)
          editor.commands.setContent(o.source.initial);
        settle(editor);
      }
      scan(editor);
    },
    onUpdate: ({ editor }) => scan(editor),
    onSelectionUpdate: ({ editor }) => {
      bubble(editor);
      o.onTable?.(editor.isActive('table'));
    },
    onBlur: ({ editor }) =>
      queueMicrotask(() => {
        if (!editor.isDestroyed && !editor.isFocused) o.onBubble(null);
      }),
  });

  /** After the first sync: a brand-new page's template and links to subpages made meanwhile. Seeding before
   *  sync would make every early client insert its own copy. */
  function settle(editor: Editor) {
    if (settled || editor.isDestroyed) return;
    settled = true;
    if (o.seed && doc!.getXmlFragment('default').length === 0) editor.commands.setContent(o.seed);
    for (const id of o.links ?? [])
      editor.commands.insertContentAt(editor.state.doc.content.size, {
        type: 'paragraph',
        content: [{ type: 'pageRef', attrs: { id, label: '' } }],
      });
  }

  // The provider's own reconnects would reuse an expired ticket, so this loop owns them: every attempt asks
  // the server for a fresh ticket first, which also tells what this user may do now.
  async function connect() {
    if (stopped || !provider || o.source.kind !== 'live') return;
    let ticket: LiveTicket;
    try {
      ticket = await o.source.ticket();
    } catch (e) {
      if (stopped) return;
      if (isGone(e) || /forbidden|private|join this space/i.test(String((e as Error)?.message ?? e))) {
        stopped = true;
        editor.setEditable(false);
        return o.onStatus(isGone(e) ? 'gone' : 'denied');
      }
      return retry();
    }
    if (stopped) return;
    if (writable && !ticket.canWrite) {
      // Downgraded: local edits made since the last sync will never be accepted. Start over from the server.
      stopped = true;
      return o.onStatus('denied');
    }
    writable = ticket.canWrite;
    provider.params = { token: ticket.token };
    provider.connect();
  }
  function retry() {
    attempts++;
    o.onStatus('offline');
    setTimeout(connect, Math.min(200 * 2 ** attempts, 8000));
  }
  provider?.on('connection-close', (event) => {
    // Stop the provider's scheduled reconnect (a no-op once `shouldConnect` is off); `connect` resumes.
    provider.shouldConnect = false;
    if (stopped) return;
    if (event?.code === 4404) {
      stopped = true;
      editor.setEditable(false);
      return o.onStatus('gone');
    }
    retry();
  });
  provider?.on('sync', (synced: boolean) => {
    if (!synced || stopped) return;
    attempts = 0;
    settle(editor);
    editor.setEditable(writable);
    // Tiptap skips the resize plugin when a live page starts read-only, before the ticket arrives.
    if (writable && !columnResizingPluginKey.get(editor.state)) {
      editor.registerPlugin(
        columnResizing({ cellMinWidth: 60, defaultCellMinWidth: 60, View: null }),
        (plugin, plugins) => [plugin, ...plugins],
      );
    }
    o.onStatus(writable ? 'live' : 'readonly');
  });
  if (provider) {
    o.onStatus('connecting');
    void connect();
  } else o.onStatus('live');

  const view = () => editor.view;
  const nodeAt = (pos: number) => editor.state.doc.nodeAt(pos);
  /** A command chain with the cursor inside the block at `pos`. */
  const inBlock = (pos: number) =>
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
        return true;
      });
  /** Replaces the typed trigger (`/hea`, `#fw`, `[[ro`) before running a command. */
  const replace = (s: MenuState) => editor.chain().focus().deleteRange({ from: s.from, to: s.to });
  const block = (type: string, attrs?: Record<string, unknown>): JSONContent => ({ type, attrs });

  return {
    editor,
    replace,
    dismiss(s: MenuState) {
      view().dispatch(view().state.tr.setMeta(menuKey, s.from));
    },
    coords(pos: number) {
      return view().coordsAtPos(pos);
    },
    insertTask(s: MenuState, id: string, label: string) {
      replace(s)
        .insertContent([
          { type: 'taskRef', attrs: { id, label } },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
    insertMention(s: MenuState, id: string, label: string) {
      replace(s)
        .insertContent([
          { type: 'mention', attrs: { id, label } },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
    insertPage(s: MenuState, id: string, label: string) {
      replace(s)
        .insertContent([
          { type: 'pageRef', attrs: { id, label } },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
    insertBoard(s: MenuState, id: string, label: string) {
      replace(s)
        .insertContent([block('boardEmbed', { id, label }), { type: 'paragraph' }])
        .run();
    },
    /** The top-level block under a screen y, for the hover handle. */
    blockAt(y: number): { pos: number; dom: HTMLElement } | null {
      const v = view(),
        box = v.dom.getBoundingClientRect();
      const hit = v.posAtCoords({ left: box.left + Math.min(60, box.width / 3), top: y });
      if (!hit) return null;
      const at = hit.inside >= 0 ? hit.inside : hit.pos;
      const resolved = v.state.doc.resolve(at);
      const pos = resolved.depth === 0 ? at : resolved.before(1);
      const dom = v.nodeDOM(pos);
      return dom instanceof HTMLElement && nodeAt(pos) ? { pos, dom } : null;
    },
    /** Starts a native ProseMirror move of the block, so the drop cursor and undo work as usual. */
    dragBlock(pos: number, e: DragEvent) {
      const v = view();
      const sel = NodeSelection.create(v.state.doc, pos);
      v.dispatch(v.state.tr.setSelection(sel));
      v.dragging = { slice: sel.content(), move: true } as typeof v.dragging;
      const dom = v.nodeDOM(pos);
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copyMove';
        e.dataTransfer.setData('text/plain', sel.node.textContent);
        if (dom instanceof HTMLElement) e.dataTransfer.setDragImage(dom, 0, 0);
      }
    },
    kind(pos: number) {
      return nodeAt(pos)?.type.name ?? '';
    },
    turnInto(pos: number, kind: string) {
      const c = inBlock(pos).clearNodes();
      if (kind === 'text') c.setParagraph();
      else if (kind === 'h1' || kind === 'h2' || kind === 'h3' || kind === 'h4')
        c.setHeading({ level: Number(kind[1]) as 1 | 2 | 3 | 4 });
      else if (kind === 'bullet') c.toggleBulletList();
      else if (kind === 'numbered') c.toggleOrderedList();
      else if (kind === 'todo') c.toggleTaskList();
      else if (kind === 'quote') c.setBlockquote();
      else if (kind === 'callout') c.wrapIn('callout');
      else if (kind === 'toggle') c.setDetails();
      c.run();
    },
    duplicate(pos: number) {
      const n = nodeAt(pos);
      if (n) view().dispatch(view().state.tr.insert(pos + n.nodeSize, n.copy(n.content)));
    },
    remove(pos: number) {
      const n = nodeAt(pos);
      if (n) view().dispatch(view().state.tr.delete(pos, pos + n.nodeSize));
    },
    move(pos: number, dir: -1 | 1) {
      const state = view().state,
        n = nodeAt(pos);
      if (!n) return;
      const index = state.doc.resolve(pos).index(0);
      const other = state.doc.maybeChild(index + dir);
      if (!other) return;
      const tr = state.tr.delete(pos, pos + n.nodeSize);
      const target = dir < 0 ? pos - other.nodeSize : pos + other.nodeSize;
      tr.insert(target, n);
      tr.setSelection(NodeSelection.create(tr.doc, target));
      view().dispatch(tr);
      view().focus();
    },
    /** Turns a block's text into a task (for a list, each item into its own task), kept as live chips. */
    convertToTasks(pos: number, create: (title: string) => { id: string; label: string }) {
      const state = view().state,
        n = nodeAt(pos);
      if (!n) return 0;
      const schema = state.schema;
      let made = 0;
      const convert = (tb: PMNode) => {
        const text = tb.textContent.trim();
        if (!text || (tb.childCount === 1 && tb.firstChild?.type.name === 'taskRef')) return tb;
        made++;
        const t = create(text);
        return schema.nodes.paragraph.create(null, schema.nodes.taskRef.create({ id: t.id, label: t.label }));
      };
      let next: PMNode;
      if (n.isTextblock) next = convert(n);
      else if (['bulletList', 'orderedList', 'taskList'].includes(n.type.name)) {
        const items: PMNode[] = [];
        n.forEach((item) => {
          const parts: PMNode[] = [];
          item.forEach((child, _offset, i) =>
            parts.push(i === 0 && child.isTextblock ? convert(child) : child),
          );
          items.push(item.copy(Fragment.fromArray(parts)));
        });
        next = n.copy(Fragment.fromArray(items));
      } else return 0;
      if (made) view().dispatch(state.tr.replaceWith(pos, pos + n.nodeSize, next));
      return made;
    },
    /** Opens the `/` menu on a new line below the block (the handle's "+"). */
    addBelow(pos: number) {
      const n = nodeAt(pos);
      if (!n) return;
      const at = pos + n.nodeSize;
      editor
        .chain()
        .focus()
        .insertContentAt(at, { type: 'paragraph', content: [{ type: 'text', text: '/' }] })
        .setTextSelection(at + 2)
        .run();
    },
    /** Stored files as blocks at `at` (default: the selection): images inline, anything else as a file card. */
    insertFiles(files: PageFile[], at?: number) {
      if (!files.length || editor.isDestroyed) return;
      const doc = editor.state.doc;
      const spot = doc.resolve(Math.min(at ?? editor.state.selection.to, doc.content.size));
      // An empty line (where `/image` was typed) becomes the files rather than staying above them; between
      // blocks they go in as they are; inside text they split the paragraph.
      const emptyLine = spot.depth > 0 && spot.parent.isTextblock && spot.parent.content.size === 0;
      const where = emptyLine ? { from: spot.before(), to: spot.after() } : spot.pos;
      const next = emptyLine
        ? doc.resolve(spot.after()).nodeAfter
        : spot.depth === 0
          ? spot.nodeAfter
          : undefined;
      const blocks: JSONContent[] = files.map((f) =>
        showsInline(f.type)
          ? { type: 'image', attrs: { file: f.file, name: f.name, alt: '', size: f.size } }
          : { type: 'file', attrs: { file: f.file, name: f.name, size: f.size, type: f.type } },
      );
      // Somewhere to keep typing below them, as after a board.
      if (next !== undefined && !next?.isTextblock) blocks.push({ type: 'paragraph' });
      editor.chain().focus().insertContentAt(where, blocks).run();
    },
    /** Swaps a pending chip for the real task or page, or (when creating it failed) back to its text. */
    patchRef(pendingId: string, to: { id: string; label: string } | null, text = '') {
      const state = view().state;
      const tr = state.tr;
      // Back to front, so earlier positions stay valid.
      const found: { pos: number; node: PMNode }[] = [];
      state.doc.descendants((n, pos) => {
        if (n.attrs.id === pendingId) found.push({ pos, node: n });
      });
      for (const { pos, node } of found.reverse()) {
        if (to) tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...to });
        else if (text) tr.replaceWith(pos, pos + node.nodeSize, state.schema.text(text));
        else tr.delete(pos, pos + node.nodeSize);
      }
      pendingTitles.delete(pendingId);
      if (found.length) view().dispatch(tr);
    },
    destroy() {
      stopped = true;
      editor.destroy();
      if (provider) {
        provider.destroy();
        doc!.destroy();
      }
    },
  };
}
export type PageEditor = ReturnType<typeof startPageEditor>;
