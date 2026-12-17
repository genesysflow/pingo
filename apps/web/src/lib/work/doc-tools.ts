import type { Editor, JSONContent } from '@tiptap/core';
import {
  ySyncPluginKey,
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
} from '@tiptap/y-tiptap';
import { createRelativePositionFromJSON } from 'yjs';
import { deflateSync, inflateSync, strToU8, strFromU8 } from 'fflate';
import { download } from './rich-utils';

export function anchor(editor: Editor) {
  const { from, to, empty } = editor.state.selection;
  const sync = ySyncPluginKey.getState(editor.state);
  if (empty || !sync) return '';
  const position = (p: number) => absolutePositionToRelativePosition(p, sync.type, sync.binding.mapping);
  return JSON.stringify({
    quote: editor.state.doc.textBetween(from, to, ' ').slice(0, 200),
    from: position(from),
    to: position(to),
  });
}
export function locate(editor: Editor, raw: string) {
  const sync = ySyncPluginKey.getState(editor.state);
  if (!sync || !raw) return;
  try {
    const a = JSON.parse(raw);
    const pos = (p: unknown) =>
      relativePositionToAbsolutePosition(
        sync.doc,
        sync.type,
        createRelativePositionFromJSON(p),
        sync.binding.mapping,
      );
    const from = pos(a.from),
      to = pos(a.to);
    if (from != null && to != null && from < to && to <= editor.state.doc.content.size) return { from, to };
  } catch {
    /* Deleted or invalid anchors keep their original quote. */
  }
}
export function quote(raw: string) {
  try {
    return String(JSON.parse(raw).quote || '');
  } catch {
    return '';
  }
}
export function pack(body: JSONContent) {
  const bytes = strToU8(JSON.stringify(body));
  if (bytes.length > 16 * 1024 * 1024) throw Error('Document too large for revision history');
  return bytes.length + ':' + btoa(strFromU8(deflateSync(bytes), true));
}
export function unpack(data: string, editor: Editor) {
  const [length, encoded] = data.split(':');
  const size = Number(length);
  if (!Number.isInteger(size) || size <= 0 || size > 16 * 1024 * 1024) throw Error('Invalid revision size');
  const bytes = inflateSync(strToU8(atob(encoded), true), { out: new Uint8Array(size) });
  const node = editor.schema.nodeFromJSON(JSON.parse(strFromU8(bytes)));
  if (node.type !== editor.schema.topNodeType) throw Error('Invalid revision');
  node.check();
  return node;
}
export const templates = {
  'Project brief': ['Overview', 'Goals', 'Scope', 'Milestones', 'Open questions'],
  'Meeting notes': ['Attendees', 'Agenda', 'Decisions', 'Action items'],
  Runbook: ['Purpose', 'Prerequisites', 'Procedure', 'Verification', 'Rollback'],
  'Decision record': ['Context', 'Options considered', 'Decision', 'Consequences'],
};
export function sections(headings: string[]): JSONContent[] {
  return headings.flatMap((text) => [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text }] },
    { type: 'paragraph' },
  ]);
}
export async function exportMarkdown(editor: Editor, title: string) {
  const [{ default: Turndown }, { gfm }] = await Promise.all([
    import('turndown'),
    import('turndown-plugin-gfm'),
  ]);
  const md = new Turndown({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  md.use(gfm);
  const el = editor.view.dom.cloneNode(true) as HTMLElement;
  el.querySelectorAll(
    '.code-tools,.code-preview,.collaboration-carets__caret,.ProseMirror-widget,.column-resize-handle',
  ).forEach((n) => n.remove());
  el.querySelectorAll('.inline-formula').forEach((n) =>
    n.replaceWith('$$' + (n.querySelector('annotation')?.textContent || n.textContent) + '$$'),
  );
  el.querySelectorAll('.external-embed').forEach((n) => n.replaceWith(n.querySelector('a')?.href || ''));
  el.querySelectorAll('.board-embed').forEach((n) => n.replaceWith('[Embedded board]'));
  el.querySelectorAll('input[type=checkbox]').forEach((n) =>
    n.replaceWith((n as HTMLInputElement).checked ? '[x] ' : '[ ] '),
  );
  download(
    (title || 'Untitled') + '.md',
    '# ' + (title || 'Untitled') + '\n\n' + md.turndown(el) + '\n',
    'text/markdown',
  );
}
export function printPage(editor: Editor, title: string) {
  const page = editor.view.dom.closest('.page-column');
  if (!page) return;
  const paper = document.createElement('article');
  paper.className = 'docs-print page-column';
  const h = document.createElement('h1');
  h.textContent = title;
  const body = page.querySelector('.page-editor')!.cloneNode(true) as HTMLElement;
  body
    .querySelectorAll(
      'button:not(.task-chip,.page-chip),input[type=file],.table-bar,.code-tools,.block-handle,.ProseMirror-widget,.collaboration-carets__caret',
    )
    .forEach((n) => n.remove());
  body.querySelectorAll('img').forEach((n) => (n.loading = 'eager'));
  paper.append(h, body);
  document.body.append(paper);
  window.addEventListener('afterprint', () => paper.remove(), { once: true });
  window.print();
}
