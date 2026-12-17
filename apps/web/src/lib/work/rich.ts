import { Node, type Editor } from '@tiptap/core';
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight';
import { common, createLowlight } from 'lowlight';
import { Color, TextStyle } from '@tiptap/extension-text-style';
import Highlight from '@tiptap/extension-highlight';
import { moveTableRow, moveTableColumn, TableMap } from '@tiptap/pm/tables';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { Table } from '@tiptap/extension-table';
import { embedUrl } from './rich-utils';

const lowlight = createLowlight(common);
const Code = CodeBlockLowlight.extend({
  addNodeView() {
    return ({ editor, node, getPos }) => {
      const dom = document.createElement('div'),
        tools = document.createElement('div'),
        select = document.createElement('select'),
        copy = document.createElement('button'),
        pre = document.createElement('pre'),
        contentDOM = document.createElement('code'),
        preview = document.createElement('div');
      dom.className = 'code-block';
      tools.className = 'code-tools';
      tools.contentEditable = 'false';
      preview.contentEditable = 'false';
      preview.className = 'code-preview';
      select.ariaLabel = 'Code language';
      select.add(new Option('Automatic', ''));
      for (const lang of [...lowlight.listLanguages(), 'mermaid', 'latex'].sort())
        select.add(new Option(lang, lang));
      select.onchange = () => {
        const pos = getPos();
        if (editor.isEditable && pos != null)
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, { language: select.value || null }),
          );
      };
      copy.type = 'button';
      copy.textContent = 'Copy';
      copy.ariaLabel = 'Copy code';
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(node.textContent);
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Copy failed';
        }
        setTimeout(() => (copy.textContent = 'Copy'), 1500);
      };
      tools.append(select, copy);
      pre.append(contentDOM);
      dom.append(tools, pre, preview);
      let timer: ReturnType<typeof setTimeout>,
        generation = 0;
      const show = () => {
        const lang = node.attrs.language || '',
          source = node.textContent;
        if (!Array.from(select.options).some((o) => o.value === lang)) select.add(new Option(lang, lang));
        select.value = lang;
        const id = ++generation;
        clearTimeout(timer);
        preview.hidden = !source || !['mermaid', 'latex', 'math'].includes(lang);
        if (preview.hidden) {
          preview.replaceChildren();
          return;
        }
        timer = setTimeout(async () => {
          try {
            if (lang === 'mermaid') {
              const { default: mermaid } = await import('mermaid');
              const { svg } = await mermaid.render(
                'diagram' + crypto.randomUUID().replaceAll('-', ''),
                source,
              );
              if (generation !== id) return;
              // An image keeps untrusted diagram markup out of the editor DOM.
              const img = document.createElement('img');
              img.alt = 'Mermaid diagram';
              img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
              preview.replaceChildren(img);
            } else await renderMath(preview, source, true, () => generation === id);
          } catch {
            if (generation === id) preview.textContent = 'Check the diagram or formula syntax.';
          }
        }, 250);
      };
      show();
      return {
        dom,
        contentDOM,
        stopEvent: (e) => tools.contains(e.target as globalThis.Node),
        ignoreMutation: (m) => tools.contains(m.target) || preview.contains(m.target),
        update: (n) => {
          if (n.type !== node.type) return false;
          node = n;
          show();
          return true;
        },
        destroy() {
          generation++;
          clearTimeout(timer);
        },
      };
    };
  },
}).configure({ lowlight });

async function renderMath(dom: HTMLElement, source: string, displayMode: boolean, current: () => boolean) {
  const [{ default: katex }] = await Promise.all([import('katex'), import('katex/dist/katex.min.css')]);
  if (current())
    katex.render(source, dom, {
      displayMode,
      throwOnError: false,
      trust: false,
      maxSize: 30,
      maxExpand: 500,
    });
}
const Formula = Node.create({
  name: 'formula',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes() {
    return { source: { default: '', parseHTML: (e) => e.dataset.formula } };
  },
  parseHTML() {
    return [{ tag: 'span[data-formula]' }];
  },
  renderHTML({ node }) {
    return ['span', { 'data-formula': node.attrs.source }, node.attrs.source];
  },
  renderText: ({ node }) => node.attrs.source,
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('span');
      dom.className = 'inline-formula';
      dom.textContent = node.attrs.source;
      void renderMath(dom, node.attrs.source, false, () => true).catch(() => {
        dom.textContent = node.attrs.source;
      });
      return { dom, ignoreMutation: () => true };
    };
  },
});
const Embed = Node.create({
  name: 'externalEmbed',
  group: 'block',
  atom: true,
  draggable: true,
  addAttributes() {
    return { url: { default: '', parseHTML: (e) => e.dataset.embed } };
  },
  parseHTML() {
    return [{ tag: 'div[data-embed]' }];
  },
  renderHTML({ node }) {
    return ['div', { 'data-embed': node.attrs.url }, node.attrs.url];
  },
  renderText: ({ node }) => node.attrs.url,
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('div');
      dom.className = 'external-embed';
      const src = embedUrl(node.attrs.url);
      if (!src) {
        dom.textContent = 'Unsupported embed';
        return { dom };
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Load ' + new URL(src).hostname + ' embed';
      const link = document.createElement('a');
      link.textContent = 'Open original ↗';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.href = node.attrs.url;
      button.onclick = () => {
        const frame = document.createElement('iframe');
        frame.title = button.textContent || 'External content';
        frame.referrerPolicy = 'no-referrer';
        frame.sandbox.add('allow-scripts', 'allow-same-origin', 'allow-presentation');
        frame.allowFullscreen = true;
        frame.src = src;
        button.replaceWith(frame);
      };
      dom.append(button, link);
      return { dom, stopEvent: () => true, ignoreMutation: () => true };
    };
  },
});
export function hasHeaderRow(table: import('@tiptap/pm/model').Node) {
  const first = table.firstChild;
  return !!first && first.content.content.every((cell) => cell.type.name === 'tableHeader');
}
type Filter = { column: number; value: string } | null;
export const filters = new PluginKey<Map<number, Filter>>('pageFilters');
export const TablePlus = Table.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      wide: { default: false, rendered: false },
      filter: { default: null, rendered: false },
    };
  },
  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      'Mod-Enter': () => this.editor.isActive('table') && this.editor.commands.addRowAfter(),
      'Mod-Backspace': () => this.editor.isActive('table') && this.editor.commands.deleteRow(),
    };
  },
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: filters,
        state: {
          init: () => new Map<number, Filter>(),
          apply(tr, old) {
            const update = tr.getMeta(filters);
            if (!tr.docChanged && !update) return old;
            const next = new Map<number, Filter>();
            old.forEach((value, pos) => {
              const mapped = tr.mapping.mapResult(pos);
              if (!mapped.deleted) next.set(mapped.pos, value);
            });
            if (update) next.set(update.pos, update.filter);
            return next;
          },
        },
        props: {
          decorations(state) {
            const personal = filters.getState(state)!;
            const decorations: Decoration[] = [];
            state.doc.descendants((node, pos) => {
              if (node.type.name !== 'table') return;
              if (node.attrs.wide)
                decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: 'table-wide' }));
              const filter = personal.has(pos) ? personal.get(pos) : node.attrs.filter;
              if (
                !filter ||
                !Number.isInteger(filter.column) ||
                filter.column < 0 ||
                typeof filter.value !== 'string'
              )
                return;
              const header = hasHeaderRow(node);
              node.forEach((row, offset, i) => {
                const cell = row.maybeChild(filter.column);
                if (
                  (!header || i > 0) &&
                  cell &&
                  cell.textBetween(0, cell.content.size, '\n') !== filter.value
                ) {
                  const start = pos + 1 + offset;
                  decorations.push(Decoration.node(start, start + row.nodeSize, { class: 'filtered-row' }));
                }
              });
            });
            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});
export function currentTable(editor: Editor) {
  const from = editor.state.selection.$from;
  for (let d = from.depth; d > 0; d--) {
    const node = from.node(d);
    if (node.type.name !== 'table' || d + 2 > from.depth) continue;
    const pos = from.before(d),
      wrapper = editor.view.nodeDOM(pos) as HTMLElement;
    const map = TableMap.get(node);
    const cell = map.findCell(from.before(d + 2) - pos - 1);
    return { node, pos, wrapper, map, row: cell.top, column: cell.left };
  }
}
export function moveAxis(editor: Editor, axis: 'row' | 'column', from: number, to: number) {
  const move = axis === 'row' ? moveTableRow : moveTableColumn;
  return move({ from, to, select: true })(editor.state, editor.view.dispatch);
}
export const richExtensions = [
  Code,
  Color,
  TextStyle,
  Highlight.configure({ multicolor: true }),
  Formula,
  Embed,
];
