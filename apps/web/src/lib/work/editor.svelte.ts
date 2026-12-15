// W0 prototype editor: TipTap on a local Y.Doc (no provider in demo mode; the spike covers /live).
// One doc per page lives in memory, so leaving a page and coming back keeps its text.
import { Editor, Node, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import * as Y from 'yjs';
import type { Work } from './store.svelte';
import { workUi } from './ui.svelte';

const docs = new Map<string, Y.Doc>();

/** Inline task chip. `label` is stored for plain-text extraction (pingo-live `text.rs` reads it);
 *  the visible chip re-renders from the store, so a board move shows up here live. */
function taskRef(work: Work) {
  return Node.create({
    name: 'taskRef',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        id: { default: null, parseHTML: (el) => el.getAttribute('data-id') },
        label: { default: '', parseHTML: (el) => el.getAttribute('data-label') ?? '' },
      };
    },
    parseHTML() {
      return [{ tag: 'span[data-task-ref]' }];
    },
    renderHTML({ HTMLAttributes, node }) {
      return [
        'span',
        mergeAttributes({ 'data-task-ref': '', 'data-id': node.attrs.id, 'data-label': node.attrs.label }),
        node.attrs.label || HTMLAttributes.label || '',
      ];
    },
    renderText({ node }) {
      return node.attrs.label;
    },
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement('button');
        dom.type = 'button';
        dom.className = 'task-chip';
        dom.contentEditable = 'false';
        const id = node.attrs.id as string;
        const stop = $effect.root(() => {
          $effect(() => {
            const t = work.task(id);
            dom.replaceChildren();
            if (!t) {
              dom.textContent = `${node.attrs.label} (deleted)`;
              return;
            }
            const done = t.status === 'done';
            const box = document.createElement('span');
            box.className = `task-chip-box${done ? ' done' : ''}`;
            box.textContent = done ? '✓' : '';
            const key = document.createElement('span');
            key.className = 'task-chip-key';
            key.textContent = work.key(t);
            const title = document.createElement('span');
            title.className = 'task-chip-title';
            title.textContent = t.title;
            const status = document.createElement('span');
            status.className = `task-chip-status s-${t.status}`;
            status.textContent = work.status(t.status).name;
            dom.append(box, key, title, status);
            dom.setAttribute('aria-label', `${work.key(t)} ${t.title}, ${work.status(t.status).name}`);
          });
        });
        dom.addEventListener('click', () => (workUi.peek = id));
        return { dom, destroy: stop };
      };
    },
  });
}

export interface PageEditorOptions {
  element: HTMLElement;
  work: Work;
  page: string;
  initial?: string;
  /** The user typed `#` after some text: open the task picker. */
  onTaskTrigger: () => void;
}

export function startPageEditor(o: PageEditorOptions) {
  let doc = docs.get(o.page);
  if (!doc) docs.set(o.page, (doc = new Y.Doc()));
  const fresh = doc.getXmlFragment('default').length === 0;
  const syncEmbeds = (editor: Editor) => {
    const ids: string[] = [];
    editor.state.doc.descendants((n) => {
      if (n.type.name === 'taskRef' && n.attrs.id) ids.push(n.attrs.id);
    });
    const before = o.work.embeds[o.page] ?? [];
    if (ids.length !== before.length || ids.some((x, i) => x !== before[i])) o.work.embeds[o.page] = ids;
  };
  const editor = new Editor({
    element: o.element,
    extensions: [
      StarterKit.configure({ undoRedo: false, link: { openOnClick: false } }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: 'Write something, or type # to embed a task…' }),
      Collaboration.configure({ document: doc }),
      taskRef(o.work),
    ],
    editorProps: {
      attributes: { 'aria-label': 'Page content', class: 'page-prose' },
      handleTextInput(view, _from, _to, text) {
        if (text !== '#') return false;
        // `#` at the start of a line stays a heading shortcut.
        if (view.state.selection.$from.parentOffset === 0) return false;
        o.onTaskTrigger();
        return true;
      },
    },
    onCreate: ({ editor }) => {
      if (fresh && o.initial) editor.commands.setContent(o.initial);
      syncEmbeds(editor);
    },
    onUpdate: ({ editor }) => syncEmbeds(editor),
  });
  return {
    editor,
    insertTask(id: string, label: string) {
      editor
        .chain()
        .focus()
        .insertContent([
          { type: 'taskRef', attrs: { id, label } },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
    caret() {
      return editor.view.coordsAtPos(editor.state.selection.from);
    },
    destroy() {
      editor.destroy();
    },
  };
}
export type PageEditor = ReturnType<typeof startPageEditor>;
