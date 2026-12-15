// W0 prototype editor: TipTap on a local Y.Doc (no provider in demo mode; the spike covers /live).
// Notion-style pieces live here: the `/`, `#` and `[[` menus (a plugin that keeps focus in the editor),
// block operations for the drag handle, and live embeds for tasks, pages and boards.
// One doc per page lives in memory, so leaving a page and coming back keeps its text.
import { Editor, Node, mergeAttributes, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { mount, unmount } from 'svelte';
import * as Y from 'yjs';
import Board from './Board.svelte';
import type { Work } from './store.svelte';
import { workNav, workUi } from './ui.svelte';

const docs = new Map<string, Y.Doc>();

// Embeds. Each stores a `label` for plain-text extraction (pingo-live `text.rs` reads it); what you see
// re-renders from the store, so a board move or a rename shows up in every page at once.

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

const taskRef = (work: Work) =>
  refNode('taskRef', 'data-task-ref', (id, dom) => {
    dom.className = 'task-chip';
    dom.addEventListener('click', () => (workUi.peek = id));
    return live(() => {
      const t = work.task(id);
      if (!t) return void dom.replaceChildren(el('span', 'task-chip-title', 'Deleted task'));
      const col = work.status(t);
      const done = col.category === 'done' || col.category === 'canceled';
      dom.replaceChildren(
        el('span', `task-chip-box${done ? ' done' : ''}`, done ? '✓' : ''),
        el('span', 'task-chip-key', work.key(t)),
        el('span', 'task-chip-title', t.title),
        el('span', `task-chip-status c-${col.category}`, col.name),
      );
      dom.setAttribute('aria-label', `${work.key(t)} ${t.title}, ${col.name}`);
    });
  });

const pageRef = (work: Work) =>
  refNode('pageRef', 'data-page-ref', (id, dom) => {
    dom.className = 'page-chip';
    dom.addEventListener('click', () => workNav.go({ kind: 'page', id }));
    return live(() => {
      const p = work.page(id);
      dom.replaceChildren(
        el('span', 'page-chip-icon', p?.icon ?? '📄'),
        el('span', 'page-chip-title', p ? p.title || 'Untitled' : 'Deleted page'),
      );
      dom.setAttribute('aria-label', `Page ${p ? p.title || 'Untitled' : 'deleted'}`);
    });
  });

/** A live board inside a page: the real Board component, so drag, peek and quick-add all work here. */
const boardEmbed = () =>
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
  content: 'paragraph+',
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

export type MenuKind = 'slash' | 'task' | 'page';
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
  const m = before.match(/(?:^|\s)(\[\[([^\]\n]{0,40})|\/([\w-]{0,20})|#([\w-]{0,30}))$/);
  if (!m) return null;
  const from = head.pos - m[1].length;
  if (menuKey.getState(view.state)?.dismissed === from) return null;
  const kind: MenuKind = m[1].startsWith('[[') ? 'page' : m[1][0] === '/' ? 'slash' : 'task';
  return { kind, query: m[2] ?? m[3] ?? m[4] ?? '', from, to: head.pos };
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

export interface PageEditorOptions {
  element: HTMLElement;
  work: Work;
  page: string;
  initial?: string;
  onMenu: (s: MenuState | null) => void;
  /** Return true when the open menu handled the key. */
  onMenuKey: (e: KeyboardEvent, s: MenuState) => boolean;
  onBubble: (at: { left: number; top: number } | null) => void;
}

export function startPageEditor(o: PageEditorOptions) {
  let doc = docs.get(o.page);
  if (!doc) docs.set(o.page, (doc = new Y.Doc()));
  const fresh = doc.getXmlFragment('default').length === 0;
  const syncRefs = (editor: Editor) => {
    const refs = { tasks: [] as string[], pages: [] as string[], boards: [] as string[] };
    editor.state.doc.descendants((n) => {
      if (!n.attrs.id) return;
      if (n.type.name === 'taskRef') refs.tasks.push(n.attrs.id);
      else if (n.type.name === 'pageRef') refs.pages.push(n.attrs.id);
      else if (n.type.name === 'boardEmbed') refs.boards.push(n.attrs.id);
    });
    const before = o.work.refs[o.page];
    if (!before || JSON.stringify(before) !== JSON.stringify(refs)) o.work.refs[o.page] = refs;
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
    extensions: [
      StarterKit.configure({ undoRedo: false, link: { openOnClick: false } }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Details.configure({ persist: true, HTMLAttributes: { class: 'toggle' } }),
      DetailsSummary,
      DetailsContent,
      Callout,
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
      taskRef(o.work),
      pageRef(o.work),
      boardEmbed(),
    ],
    editorProps: { attributes: { 'aria-label': 'Page content', class: 'page-prose' } },
    onCreate: ({ editor }) => {
      if (fresh && o.initial) editor.commands.setContent(o.initial);
      // Subpages made from the sidebar show up as link blocks at the end, as in Notion.
      for (const id of o.work.pendingLinks[o.page] ?? []) {
        const p = o.work.page(id);
        if (!p) continue;
        editor.commands.insertContentAt(editor.state.doc.content.size, {
          type: 'paragraph',
          content: [{ type: 'pageRef', attrs: { id, label: p.title || 'Untitled' } }],
        });
      }
      delete o.work.pendingLinks[o.page];
      // First in line, so an open menu sees Enter and arrows before the editor's own keymaps.
      editor.registerPlugin(menuPlugin(o.onMenu, o.onMenuKey), (plugin, plugins) => [plugin, ...plugins]);
      syncRefs(editor);
    },
    onUpdate: ({ editor }) => syncRefs(editor),
    onSelectionUpdate: ({ editor }) => bubble(editor),
    onBlur: ({ editor }) =>
      queueMicrotask(() => {
        if (!editor.isDestroyed && !editor.isFocused) o.onBubble(null);
      }),
  });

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
      else if (kind === 'h1' || kind === 'h2' || kind === 'h3')
        c.setHeading({ level: Number(kind[1]) as 1 | 2 | 3 });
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
    destroy() {
      editor.destroy();
    },
  };
}
export type PageEditor = ReturnType<typeof startPageEditor>;
