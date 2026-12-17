// Outline documents → page documents (TipTap JSON in the page editor's schema). Two sources: the ProseMirror JSON
// of Outline's JSON export, and the markdown of its Markdown export. Pure functions: no DOM, no editor, so they
// run in tests and before anything is written.
//
// Images and attachments that came in the export (and were uploaded) become image and file blocks; images are
// blocks in pages, so an image inside a line splits it. What doesn't fit the page schema degrades visibly rather
// than vanishing: images that aren't in the export, or sit where blocks can't (headings),
// become a bracketed placeholder. Imported mentions have a display label but no Pingo user ID.
import { embedUrl } from '../rich-utils';
import type { JSONContent } from '@tiptap/core';
import { marked, type Token, type Tokens } from 'marked';
import { emoji } from '../../logic/chat';
import { showsInline, type PageFile } from '../file-types';

/** What an import couldn't bring over as it was. */
export interface Degraded {
  images: number;
  attachments: number;
  tables: number;
  comments: number;
  embeds: number;
  mentions: number;
  /** Links to Outline documents that aren't in the export: they'd point nowhere here. */
  links: number;
  /** Outline nodes this importer doesn't know; their text is kept. */
  unknown: number;
}
export const noneDegraded = (): Degraded => ({
  images: 0,
  attachments: 0,
  tables: 0,
  comments: 0,
  embeds: 0,
  mentions: 0,
  links: 0,
  unknown: 0,
});

export interface ConvertContext {
  /** The new page for a link or document id, if it points at a page of this import. */
  page: (ref: string) => string | undefined;
  /** The app URL of a page. */
  url: (page: string) => string;
  /** The uploaded file for an image `src` or attachment `href`, if it is a file of the export. */
  file: (ref: string) => PageFile | undefined;
  degraded: Degraded;
}

type Mark = { type: string; attrs?: Record<string, unknown> };
type J = JSONContent;

const text = (value: string, marks: Mark[] = []): J[] =>
  value ? [marks.length ? { type: 'text', text: value, marks } : { type: 'text', text: value }] : [];
const paragraph = (content: J[] = []): J =>
  content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
const SAFE_HREF = /^(https?:|mailto:|\/|#)/i;
const WEB = /^https?:\/\//i;

const imageBlock = (f: PageFile, alt: string): J => ({
  type: 'image',
  attrs: { file: f.file, name: f.name, alt, size: f.size },
});
const fileBlock = (f: PageFile): J => ({
  type: 'file',
  attrs: { file: f.file, name: f.name, size: f.size, type: f.type },
});
const isFileBlock = (n: J) => n.type === 'image' || n.type === 'file';
/** An image as an image block (a file block for images browsers don't show), or a placeholder when it isn't a
 *  file of the export. A placeholder for an image on the web links to it. */
function image(src: string, alt: string, ctx: ConvertContext, marks: Mark[] = []): J[] {
  const f = ctx.file(src);
  if (f) return [showsInline(f.type) ? imageBlock(f, alt) : fileBlock(f)];
  ctx.degraded.images++;
  const label = `[Image${alt ? `: ${alt}` : ''}]`;
  return text(
    label,
    WEB.test(src.trim()) ? withMark(marks, { type: 'link', attrs: { href: src.trim() } }) : marks,
  );
}
/** An attachment (or video) as a file block, or a placeholder when it isn't a file of the export. */
function attachment(href: string, label: string, ctx: ConvertContext): J {
  const f = ctx.file(href);
  if (f) return fileBlock(f);
  ctx.degraded.attachments++;
  const h = href.trim();
  return paragraph(text(label, WEB.test(h) ? [{ type: 'link', attrs: { href: h } }] : []));
}
/** The placeholder for an image or file block where only text can go. */
function placeholder(n: J, ctx: ConvertContext): J[] {
  if (n.type === 'image') {
    ctx.degraded.images++;
    return text(`[Image${n.attrs?.alt ? `: ${n.attrs.alt}` : ''}]`);
  }
  ctx.degraded.attachments++;
  return text(`[Attachment: ${n.attrs?.name || 'file'}]`);
}
/** Inline content for places that only hold text (headings): image and file blocks as placeholders. */
function inlineOnly(inline: J[], ctx: ConvertContext): J[] {
  return inline.some(isFileBlock)
    ? inline.flatMap((n) => (isFileBlock(n) ? placeholder(n, ctx) : [n]))
    : inline;
}
const blank = (n: J) => n.type === 'hardBreak' || (n.type === 'text' && !n.text?.trim());
/** A paragraph's inline content as blocks: an image or file in a line splits it around the block. */
function blocks(inline: J[]): J[] {
  if (!inline.some(isFileBlock)) return [paragraph(inline)];
  const out: J[] = [];
  let run: J[] = [];
  const flush = () => {
    if (run.some((n) => !blank(n))) {
      while (run[0]?.type === 'hardBreak') run.shift();
      while (run.at(-1)?.type === 'hardBreak') run.pop();
      out.push(paragraph(run));
    }
    run = [];
  };
  for (const n of inline) {
    if (isFileBlock(n)) {
      flush();
      out.push(n);
    } else run.push(n);
  }
  flush();
  return out;
}

/** A link mark for `href`, pointed at the imported page when it is one; unsafe schemes get no link. */
function linkMark(href: string, ctx: ConvertContext): Mark | null {
  const page = ctx.page(href);
  if (page) return { type: 'link', attrs: { href: ctx.url(page) } };
  const h = href.trim();
  // Outline's own paths (`/doc/…`) and export-relative `.md` files that aren't in this import: on this server
  // they'd lead nowhere, so they become plain text. So do links to Outline's attachment URLs.
  if (/^\/api\/(attachments|files)\./.test(h)) return null;
  if (h.startsWith('/doc/') || (!/^[a-z][\w+.-]*:/i.test(h) && /\.md(?:$|[?#])/i.test(h))) {
    ctx.degraded.links++;
    return null;
  }
  return SAFE_HREF.test(h) ? { type: 'link', attrs: { href: h } } : null;
}
/** The code mark excludes every other mark in the page schema. */
function withMark(marks: Mark[], mark: Mark | null): Mark[] {
  if (!mark) return marks;
  if (marks.some((m) => m.type === 'code')) return marks;
  if (mark.type === 'code') return [mark];
  return marks.some((m) => m.type === mark.type) ? marks : [...marks, mark];
}
function plainText(nodes: J[] | undefined): string {
  return (nodes ?? [])
    .map((n) => (n.type === 'text' ? (n.text ?? '') : n.type === 'hardBreak' ? ' ' : plainText(n.content)))
    .join('');
}
/** List items start with a paragraph in the page schema. */
function itemContent(blocks: J[]): J[] {
  return blocks[0]?.type === 'paragraph' ? blocks : [paragraph(), ...blocks];
}
/** A page table. Cells hold blocks; a row shorter than the widest one is padded, since the table editor
 *  expects every row to span the same columns. */
function table(rows: { header: boolean; attrs?: Record<string, unknown>; content: J[] }[][]): J {
  if (!rows.length) return paragraph();
  // A vertically merged cell occupies columns in subsequent rows without repeating the cell.
  const ending = Array<number>(rows.length + 1).fill(0);
  let carried = 0,
    columns = 1;
  const widths = rows.map((row, i) => {
    carried -= ending[i];
    let width = carried;
    for (const { attrs } of row) {
      const across = Number(attrs?.colspan ?? 1);
      const down = Number(attrs?.rowspan ?? 1);
      width += across;
      if (down > 1) {
        carried += across;
        ending[i + down] += across;
      }
    }
    columns = Math.max(columns, width);
    return width;
  });
  // Bound expansion of ragged or malformed exports before allocating the rectangular grid.
  if (columns * rows.length > 1_000_000) throw new Error('The imported table exceeds one million cells.');
  return {
    type: 'table',
    content: rows.map((row, index) => {
      const cells: J[] = row.map((c) => ({
        type: c.header ? 'tableHeader' : 'tableCell',
        ...(c.attrs ? { attrs: c.attrs } : {}),
        content: nonEmpty(c.content),
      }));
      for (let i = widths[index]; i < columns; i++) cells.push({ type: 'tableCell', content: [paragraph()] });
      return { type: 'tableRow', content: cells };
    }),
  };
}
export function doc(blocks: J[]): J {
  return { type: 'doc', content: blocks.length ? blocks : [paragraph()] };
}
/** The fallback when a converted document still doesn't fit the schema: its text, one paragraph per block. */
export function textOnly(json: J): J {
  const lines: string[] = [];
  const walk = (n: J) => {
    if (n.type === 'image') lines.push(`[Image${n.attrs?.alt ? `: ${n.attrs.alt}` : ''}]`);
    else if (n.type === 'file') lines.push(`[Attachment: ${n.attrs?.name || 'file'}]`);
    else if (n.content?.some((c) => c.type === 'text')) lines.push(plainText(n.content));
    else n.content?.forEach(walk);
  };
  walk(json);
  return doc(lines.filter((l) => l.trim()).map((l) => paragraph(text(l))));
}

// ---- Outline ProseMirror JSON -------------------------------------------------------------------------------

export interface OutlineNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: OutlineNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

const NOTICE_EMOJI: Record<string, string> = { info: 'ℹ️', success: '✅', tip: '💡', warning: '⚠️' };
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

function outlineMarks(marks: OutlineNode['marks'], ctx: ConvertContext): Mark[] {
  let out: Mark[] = [];
  for (const m of marks ?? []) {
    if (m.type === 'comment') {
      // Standard Outline exports carry the anchor, without the discussion's message bodies.
      ctx.degraded.comments++;
      out = withMark(out, { type: 'highlight', attrs: { color: '#ffe28a' } });
      continue;
    }
    const color = str(m.attrs?.color);
    const safe = /^#[0-9a-f]{3,8}$/i.test(color) || /^[a-z]{3,20}$/i.test(color);
    const mapped: Mark | null =
      m.type === 'highlight'
        ? { type: 'highlight', attrs: { color: safe ? color : '#ffe28a' } }
        : (m.type === 'color' || m.type === 'text_color' || m.type === 'textStyle') && safe
          ? { type: 'textStyle', attrs: { color } }
          : m.type === 'strong' || m.type === 'bold'
            ? { type: 'bold' }
            : m.type === 'em' || m.type === 'italic'
              ? { type: 'italic' }
              : m.type === 'strikethrough'
                ? { type: 'strike' }
                : m.type === 'underline'
                  ? { type: 'underline' }
                  : m.type === 'code_inline' || m.type === 'code'
                    ? { type: 'code' }
                    : m.type === 'link'
                      ? linkMark(str(m.attrs?.href), ctx)
                      : null;
    out = withMark(out, mapped);
  }
  return out;
}
function outlineText(n: OutlineNode): string {
  return n.text ?? (n.content ?? []).map(outlineText).join('');
}

function outlineInline(nodes: OutlineNode[] | undefined, ctx: ConvertContext, marks: Mark[] = []): J[] {
  const out: J[] = [];
  for (const n of nodes ?? []) {
    switch (n.type) {
      case 'text': {
        // A link to another imported document becomes that page's chip: links in pages don't open on click,
        // chips do, and chips count as backlinks. Text split by marks under one link gives one chip.
        const href = n.marks?.find((m) => m.type === 'link')?.attrs?.href;
        const target = typeof href === 'string' ? ctx.page(href) : undefined;
        if (target) {
          const last = out.at(-1);
          if (!(last?.type === 'pageRef' && last.attrs?.id === target))
            out.push({ type: 'pageRef', attrs: { id: target, label: '' } });
          break;
        }
        out.push(
          ...text(n.text ?? '', [...marks, ...outlineMarks(n.marks, ctx)].reduce(withMark, [] as Mark[])),
        );
        break;
      }
      case 'br':
      case 'hard_break':
        out.push({ type: 'hardBreak' });
        break;
      case 'mention': {
        const target = ctx.page(str(n.attrs?.modelId));
        if (target) out.push({ type: 'pageRef', attrs: { id: target, label: '' } });
        else {
          ctx.degraded.mentions++;
          out.push({ type: 'mention', attrs: { label: str(n.attrs?.label) || 'someone' } });
        }
        break;
      }
      case 'emoji': {
        const name = str(n.attrs?.['data-name']);
        out.push(...text((emoji as Record<string, string>)[name] ?? `:${name}:`, marks));
        break;
      }
      case 'image': {
        const nodes = image(str(n.attrs?.src), str(n.attrs?.alt), ctx, marks);
        const first = nodes[0];
        if (first?.type === 'image' && first.attrs) {
          const align = str(n.attrs?.align ?? n.attrs?.alignment);
          if (['left', 'center', 'right'].includes(align)) first.attrs.align = align;
          if (n.attrs?.caption) first.attrs.caption = str(n.attrs.caption);
        }
        out.push(...nodes);
        break;
      }
      case 'math_inline':
        out.push({ type: 'formula', attrs: { source: outlineText(n) || str(n.attrs?.latex) } });
        break;
      default:
        if (n.content) out.push(...outlineInline(n.content, ctx, marks));
        else if (n.text) out.push(...text(n.text, marks));
    }
  }
  return out;
}

const isInline = (n: OutlineNode) =>
  ['text', 'br', 'hard_break', 'mention', 'emoji', 'image', 'math_inline'].includes(n.type);

function outlineBlocks(nodes: OutlineNode[] | undefined, ctx: ConvertContext): J[] {
  const out: J[] = [];
  for (const n of nodes ?? []) {
    switch (n.type) {
      case 'paragraph':
        out.push(...blocks(outlineInline(n.content, ctx)));
        break;
      case 'heading':
        out.push({
          type: 'heading',
          attrs: { level: Math.min(6, Math.max(1, Number(n.attrs?.level) || 1)) },
          content: inlineOnly(outlineInline(n.content, ctx), ctx),
        });
        break;
      case 'bullet_list':
        out.push({ type: 'bulletList', content: listItems(n, 'listItem', ctx) });
        break;
      case 'ordered_list':
        out.push({
          type: 'orderedList',
          attrs: { start: Number(n.attrs?.order) || 1 },
          content: listItems(n, 'listItem', ctx),
        });
        break;
      case 'checkbox_list':
        out.push({ type: 'taskList', content: listItems(n, 'taskItem', ctx) });
        break;
      case 'list_item':
      case 'checkbox_item':
        // Loose items outside a list: their content stands on its own.
        out.push(...outlineBlocks(n.content, ctx));
        break;
      case 'code_fence':
      case 'code_block':
      case 'math_block': {
        const language = n.type === 'math_block' ? 'latex' : str(n.attrs?.language) || null;
        out.push({
          type: 'codeBlock',
          attrs: { language },
          content: text(outlineText(n) || (n.type === 'math_block' ? str(n.attrs?.latex) : '')),
        });
        break;
      }
      case 'blockquote':
        out.push({ type: 'blockquote', content: nonEmpty(outlineBlocks(n.content, ctx)) });
        break;
      case 'container_notice':
        out.push({
          type: 'callout',
          attrs: { emoji: NOTICE_EMOJI[str(n.attrs?.style)] ?? '💡' },
          content: nonEmpty(outlineBlocks(n.content, ctx)),
        });
        break;
      case 'container_toggle': {
        const [head, ...rest] = n.content ?? [];
        out.push({
          type: 'details',
          content: [
            { type: 'detailsSummary', content: text(head ? outlineText(head) : '') },
            { type: 'detailsContent', content: nonEmpty(outlineBlocks(rest, ctx)) },
          ],
        });
        break;
      }
      case 'hr':
      case 'horizontal_rule':
        out.push({ type: 'horizontalRule' });
        break;
      case 'table':
        out.push(
          table(
            (n.content ?? []).map((tr, i, rows) =>
              (tr.content ?? []).map((cell) => ({
                header: cell.type === 'th' || cell.type === 'table_header',
                attrs: cellAttrs(cell, rows.length - i),
                content: outlineBlocks(cell.content, ctx),
              })),
            ),
          ),
        );
        break;
      case 'embed': {
        const href = str(n.attrs?.href);
        if (embedUrl(href)) {
          out.push({ type: 'externalEmbed', attrs: { url: href } });
          break;
        }
        ctx.degraded.embeds++;
        out.push(
          paragraph(
            text(
              href,
              [linkMark(href, ctx)].filter((m): m is Mark => !!m),
            ),
          ),
        );
        break;
      }
      case 'attachment':
        out.push(attachment(str(n.attrs?.href), `[Attachment: ${str(n.attrs?.title) || 'file'}]`, ctx));
        break;
      case 'video':
        out.push(
          attachment(str(n.attrs?.src), `[Video${n.attrs?.title ? `: ${str(n.attrs.title)}` : ''}]`, ctx),
        );
        break;
      default:
        if (isInline(n)) out.push(...blocks(outlineInline([n], ctx)));
        else {
          ctx.degraded.unknown++;
          const kids = n.content ?? [];
          if (kids.length && kids.every(isInline)) out.push(...blocks(outlineInline(kids, ctx)));
          else if (kids.length) out.push(...outlineBlocks(kids, ctx));
          else if (n.text) out.push(paragraph(text(n.text)));
        }
    }
  }
  return out;
}
const nonEmpty = (blocks: J[]) => (blocks.length ? blocks : [paragraph()]);
const ALIGN = ['left', 'center', 'right'];
/** Outline's cell spans, widths and alignment. */
function cellAttrs(cell: OutlineNode, remainingRows: number): Record<string, unknown> | undefined {
  const a = cell.attrs ?? {};
  const attrs: Record<string, unknown> = {};
  if (ALIGN.includes(str(a.alignment))) attrs.align = a.alignment;
  const colspan = Number(a.colspan) || 1,
    rowspan = Number(a.rowspan) || 1;
  if (Number.isInteger(colspan) && colspan > 1 && colspan <= 1000) attrs.colspan = colspan;
  if (Number.isInteger(rowspan) && rowspan > 1 && rowspan <= remainingRows) attrs.rowspan = rowspan;
  if (
    Array.isArray(a.colwidth) &&
    a.colwidth.length === (attrs.colspan ?? 1) &&
    a.colwidth.every((w) => Number.isSafeInteger(Number(w)) && Number(w) > 0)
  )
    attrs.colwidth = a.colwidth.map(Number);
  return Object.keys(attrs).length ? attrs : undefined;
}
function listItems(list: OutlineNode, type: 'listItem' | 'taskItem', ctx: ConvertContext): J[] {
  const items = (list.content ?? []).map((item) => ({
    type,
    ...(type === 'taskItem' ? { attrs: { checked: item.attrs?.checked === true } } : {}),
    content: itemContent(outlineBlocks(item.content, ctx)),
  }));
  return items.length ? items : [{ type, content: [paragraph()] }];
}
export function fromOutline(data: OutlineNode | undefined, ctx: ConvertContext): J {
  return doc(outlineBlocks(data?.type === 'doc' ? data.content : data ? [data] : [], ctx));
}

// ---- Markdown ------------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
};
const decode = (s: string) =>
  s.replace(
    /&(#\d+|#x[0-9a-f]+|\w+);/gi,
    (m, e: string) =>
      ENTITIES[e.toLowerCase()] ??
      (e[0] === '#'
        ? String.fromCodePoint(
            e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10),
          )
        : m),
  );

function mdInline(tokens: Token[] | undefined, ctx: ConvertContext, marks: Mark[] = []): J[] {
  const out: J[] = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case 'text': {
        const tt = t as Tokens.Text;
        if (tt.tokens?.length) out.push(...mdInline(tt.tokens, ctx, marks));
        else
          for (const chunk of decode(tt.text).split(/(\$\$[^$]+\$\$|==[^=]+==)/g)) {
            if (chunk.startsWith('$$') && chunk.endsWith('$$') && chunk.length > 4)
              out.push({ type: 'formula', attrs: { source: chunk.slice(2, -2) } });
            else if (chunk.startsWith('==') && chunk.endsWith('==') && chunk.length > 4)
              out.push(
                ...text(
                  chunk.slice(2, -2),
                  withMark(marks, { type: 'highlight', attrs: { color: '#ffe28a' } }),
                ),
              );
            else out.push(...text(chunk, marks));
          }
        break;
      }
      case 'escape':
        out.push(...text((t as Tokens.Escape).text, marks));
        break;
      case 'strong':
        out.push(...mdInline((t as Tokens.Strong).tokens, ctx, withMark(marks, { type: 'bold' })));
        break;
      case 'em':
        out.push(...mdInline((t as Tokens.Em).tokens, ctx, withMark(marks, { type: 'italic' })));
        break;
      case 'del':
        out.push(...mdInline((t as Tokens.Del).tokens, ctx, withMark(marks, { type: 'strike' })));
        break;
      case 'codespan':
        out.push(...text(decode((t as Tokens.Codespan).text), [{ type: 'code' }]));
        break;
      case 'br':
        out.push({ type: 'hardBreak' });
        break;
      case 'link': {
        const l = t as Tokens.Link;
        if (l.href.startsWith('mention:')) {
          // Outline writes people as `@[Name](mention://…)`; the `@` is already in the text before it.
          ctx.degraded.mentions++;
          const before = out.at(-1);
          if (before?.type === 'text' && before.text?.endsWith('@')) {
            before.text = before.text.slice(0, -1);
            if (!before.text) out.pop();
          }
          out.push({ type: 'mention', attrs: { label: decode(l.text) } });
        } else {
          // As in Outline's JSON: a link to an imported page becomes its chip. Outline writes attachments as
          // links to their file in the export (`[name 12 kB](uploads/…)`): those become file blocks.
          const target = ctx.page(l.href);
          const f = target ? undefined : ctx.file(l.href);
          if (target) out.push({ type: 'pageRef', attrs: { id: target, label: '' } });
          else if (f) out.push(fileBlock(f));
          else out.push(...mdInline(l.tokens, ctx, withMark(marks, linkMark(l.href, ctx))));
        }
        break;
      }
      case 'image': {
        const img = t as Tokens.Image;
        out.push(...image(img.href, decode(img.text), ctx, marks));
        break;
      }
      case 'html': {
        const h = (t as Tokens.HTML).text;
        if (/^<br\s*\/?>$/i.test(h.trim())) out.push({ type: 'hardBreak' });
        else out.push(...text(h, marks));
        break;
      }
      default:
        if ('tokens' in t && Array.isArray(t.tokens)) out.push(...mdInline(t.tokens as Token[], ctx, marks));
        else if ('text' in t && typeof t.text === 'string') out.push(...text(decode(t.text), marks));
    }
  }
  return out;
}

function mdBlocks(tokens: Token[], ctx: ConvertContext): J[] {
  const out: J[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case 'space':
      case 'def':
        break;
      case 'heading': {
        const h = t as Tokens.Heading;
        out.push({
          type: 'heading',
          attrs: { level: Math.min(6, h.depth) },
          content: inlineOnly(mdInline(h.tokens, ctx), ctx),
        });
        break;
      }
      case 'paragraph':
        out.push(...blocks(mdInline((t as Tokens.Paragraph).tokens, ctx)));
        break;
      case 'text': {
        const tt = t as Tokens.Text;
        out.push(...blocks(tt.tokens ? mdInline(tt.tokens, ctx) : text(decode(tt.text))));
        break;
      }
      case 'list': {
        const l = t as Tokens.List;
        const task = l.items.some((i) => i.task);
        const type = task ? 'taskItem' : 'listItem';
        const content = l.items.map((i) => ({
          type,
          ...(task ? { attrs: { checked: !!i.checked } } : {}),
          content: itemContent(
            mdBlocks(
              i.tokens.filter((x) => x.type !== 'checkbox'),
              ctx,
            ),
          ),
        }));
        out.push(
          task
            ? { type: 'taskList', content }
            : l.ordered
              ? { type: 'orderedList', attrs: { start: Number(l.start) || 1 }, content }
              : { type: 'bulletList', content },
        );
        break;
      }
      case 'code': {
        const c = t as Tokens.Code;
        out.push({ type: 'codeBlock', attrs: { language: c.lang?.trim() || null }, content: text(c.text) });
        break;
      }
      case 'blockquote':
        out.push({ type: 'blockquote', content: nonEmpty(mdBlocks((t as Tokens.Blockquote).tokens, ctx)) });
        break;
      case 'hr':
        out.push({ type: 'horizontalRule' });
        break;
      case 'table': {
        const tb = t as Tokens.Table;
        const cell = (header: boolean) => (c: Tokens.TableCell, i: number) => ({
          header,
          ...(tb.align[i] ? { attrs: { align: tb.align[i] } } : {}),
          content: blocks(mdInline(c.tokens, ctx)),
        });
        out.push(table([tb.header.map(cell(true)), ...tb.rows.map((r) => r.map(cell(false)))]));
        break;
      }
      case 'html': {
        const plain = (t as Tokens.HTML).text.replace(/<[^>]*>/g, '').trim();
        if (plain) out.push(paragraph(text(decode(plain))));
        break;
      }
      default:
        if ('tokens' in t && Array.isArray(t.tokens)) out.push(...blocks(mdInline(t.tokens as Token[], ctx)));
        else if ('text' in t && typeof t.text === 'string' && t.text.trim())
          out.push(paragraph(text(t.text)));
    }
  }
  return out;
}

/** Outline's own markdown blocks: `:::info` … `:::` notices and `+++` … `+++` toggles, outside code fences. */
function outlineMarkdown(md: string, ctx: ConvertContext): J[] {
  const lines = md.split(/\r?\n/);
  const out: J[] = [];
  let buffer: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (buffer.length) out.push(...mdBlocks(marked.lexer(buffer.join('\n'), { gfm: true }), ctx));
    buffer = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (f) fence = fence === null ? f[1][0] : line.trim().startsWith(fence) ? null : fence;
    const notice = fence === null && !f ? line.match(/^:::\s*(\w+)\s*$/) : null;
    const toggle = fence === null && !f ? line.match(/^(\+{3,})\s*(.*)$/) : null;
    if (!notice && !toggle) {
      if (fence !== null || f) buffer.push(line);
      // Outline writes an empty paragraph as a lone `\`, and template placeholders as `!!text!!`.
      else if (line.trim() === '\\') buffer.push('');
      else buffer.push(line.replace(/!!(.+?)!!/g, '$1'));
      continue;
    }
    // Find the closing line, allowing the same kind to nest inside.
    const open = notice ? /^:::\s*\w+\s*$/ : /^\+{3,}\s*\S.*$/;
    const close = notice ? /^:::\s*$/ : /^\+{3,}\s*$/;
    let depth = 1,
      j = i + 1;
    for (; j < lines.length; j++) {
      if (close.test(lines[j])) depth--;
      else if (open.test(lines[j])) depth++;
      if (depth === 0) break;
    }
    if (j >= lines.length) {
      buffer.push(line); // unclosed: plain text
      continue;
    }
    flush();
    const inner = outlineMarkdown(lines.slice(i + 1, j).join('\n'), ctx);
    if (notice) {
      out.push({
        type: 'callout',
        attrs: { emoji: NOTICE_EMOJI[notice[1]] ?? '💡' },
        content: nonEmpty(inner),
      });
    } else {
      const summary = toggle![2].trim();
      const head = summary ? undefined : inner[0];
      const rest = summary ? inner : inner.slice(1);
      out.push({
        type: 'details',
        content: [
          { type: 'detailsSummary', content: text(summary || plainText(head?.content)) },
          { type: 'detailsContent', content: nonEmpty(rest) },
        ],
      });
    }
    i = j;
  }
  flush();
  return out;
}

export function fromMarkdown(md: string, title: string, ctx: ConvertContext): J {
  // The export repeats the title as a first `# Title` line; the page has a title of its own.
  const first = md.match(/^\s*#\s+(.+?)\s*#*\s*(?:\r?\n|$)/);
  const body = first && first[1].trim() === title.trim() ? md.slice(first[0].length) : md;
  return doc(outlineMarkdown(body, ctx));
}
