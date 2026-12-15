// Outline exports → an import plan: the page tree, and for each page a way to build its document once the new
// pages' ids are known (links between documents need them). Reads both export formats Outline offers:
//
// - JSON: `metadata.json` plus one `<Collection>.json` per collection, each `{ collection, documents,
//   attachments }`. Documents carry ProseMirror JSON in `data`; `collection.documentStructure` gives the order.
// - Markdown: one folder per collection, `Parent.md` beside a `Parent/` folder of its children.
//
// A lone `.md` file or a collection `.json` works too. Attachments in the zip are counted, never read.
import type { JSONContent } from '@tiptap/core';
import { strFromU8, unzipSync } from 'fflate';
import {
  fromMarkdown,
  fromOutline,
  noneDegraded,
  type ConvertContext,
  type Degraded,
  type OutlineNode,
} from './convert';

export interface ImportNode {
  key: string;
  title: string;
  icon?: string;
  /** Builds the page's document; `page` maps another node's key to its new page id. */
  body?: (
    page: (key: string) => string | undefined,
    url: (id: string) => string,
    degraded: Degraded,
  ) => JSONContent;
  children: ImportNode[];
}
export interface ImportPlan {
  format: 'json' | 'markdown';
  roots: ImportNode[];
  pages: number;
  /** Files in the zip that aren't documents (images, attachments): they stay behind. */
  files: number;
  /** What a conversion with every link resolved would degrade, for the summary before importing. */
  degraded: Degraded;
}

export class ImportError extends Error {}

const DOC = /\.(md|markdown)$/i;
const MAX_TITLE = 120;

/** An Outline icon is either an emoji or the name of one of its own icons; only emoji carry over. */
function emojiIcon(icon: unknown): string | undefined {
  return typeof icon === 'string' && /\p{Extended_Pictographic}/u.test(icon) && [...icon].length <= 8
    ? icon
    : undefined;
}
const clampTitle = (t: string) => [...t.replace(/\s+/g, ' ').trim()].slice(0, MAX_TITLE).join('').trim();

interface Collection {
  collection?: {
    id?: string;
    name?: string;
    icon?: string;
    data?: OutlineNode;
    documentStructure?: Structure[];
  };
  documents?: Record<string, OutlineDoc>;
}
interface Structure {
  id: string;
  children?: Structure[];
}
interface OutlineDoc {
  id: string;
  urlId?: string;
  title?: string;
  icon?: string;
  emoji?: string;
  data?: OutlineNode;
  parentDocumentId?: string | null;
}

function ctxFor(
  resolve: (ref: string) => string | undefined,
  page: (key: string) => string | undefined,
  url: (id: string) => string,
  degraded: Degraded,
): ConvertContext {
  return {
    page: (ref) => {
      const key = resolve(ref);
      return key ? page(key) : undefined;
    },
    url,
    degraded,
  };
}

function fromCollections(collections: Collection[]): ImportNode[] {
  // Links in Outline point at `/doc/<slug>-<urlId>` (sometimes on the full origin); mentions at the id.
  const byId = new Map<string, string>();
  const byUrlId = new Map<string, string>();
  for (const c of collections)
    for (const d of Object.values(c.documents ?? {})) {
      byId.set(d.id, d.id);
      if (d.urlId) byUrlId.set(d.urlId, d.id);
    }
  const resolve = (ref: string) => {
    if (byId.has(ref)) return ref;
    const m = ref.match(/\/doc\/(?:[^/?#]*-)?([A-Za-z0-9]+)(?:[/?#]|$)/);
    return m ? byUrlId.get(m[1]) : undefined;
  };
  return collections.map((c, ci) => {
    const docs = c.documents ?? {};
    const made = new Map<string, ImportNode>();
    const node = (d: OutlineDoc): ImportNode => {
      const n: ImportNode = {
        key: d.id,
        title: clampTitle(d.title ?? '') || 'Untitled',
        icon: emojiIcon(d.icon ?? d.emoji),
        body: (page, url, degraded) => fromOutline(d.data, ctxFor(resolve, page, url, degraded)),
        children: [],
      };
      made.set(d.id, n);
      return n;
    };
    const walk = (s: Structure[] | undefined): ImportNode[] =>
      (s ?? [])
        .filter((x) => docs[x.id] && !made.has(x.id))
        .map((x) => {
          const n = node(docs[x.id]);
          n.children = walk(x.children);
          return n;
        });
    const top = walk(c.collection?.documentStructure);
    // Documents the structure doesn't list (it only lists what the exporter could see as published) still come,
    // under their parent when that came too.
    const rest = Object.values(docs).filter((d) => !made.has(d.id));
    for (const d of rest) node(d);
    for (const d of rest) {
      const parent = d.parentDocumentId ? made.get(d.parentDocumentId) : undefined;
      (parent && parent !== made.get(d.id) ? parent.children : top).push(made.get(d.id)!);
    }
    const data = c.collection?.data;
    return {
      key: `collection:${c.collection?.id ?? ci}`,
      title: clampTitle(c.collection?.name ?? '') || 'Collection',
      icon: emojiIcon(c.collection?.icon),
      body: data
        ? (page, url, degraded) => fromOutline(data, ctxFor(resolve, page, url, degraded))
        : undefined,
      children: top,
    };
  });
}

const dirname = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

function fromMarkdownFiles(files: [string, string][]): ImportNode[] {
  const nodes = new Map<string, ImportNode>();
  const roots: ImportNode[] = [];
  const ensure = (key: string): ImportNode => {
    let n = nodes.get(key);
    if (n) return n;
    n = { key, title: clampTitle(basename(key)) || 'Untitled', children: [] };
    nodes.set(key, n);
    const parent = dirname(key);
    (parent ? ensure(parent).children : roots).push(n);
    return n;
  };
  for (const [path, md] of files) {
    const key = path.replace(DOC, '');
    const n = ensure(key);
    // Relative links to other `.md` files of the export become links to their pages.
    const resolve = (ref: string) => {
      if (/^[a-z][\w+.-]*:/i.test(ref) || ref.startsWith('/') || ref.startsWith('#')) return undefined;
      let target: string;
      try {
        target = decodeURIComponent(ref.split(/[?#]/)[0]);
      } catch {
        return undefined;
      }
      if (!DOC.test(target)) return undefined;
      const k = normalize(`${dirname(path)}/${target}`).replace(DOC, '');
      return nodes.has(k) ? k : undefined;
    };
    n.body = (page, url, degraded) => fromMarkdown(md, n.title, ctxFor(resolve, page, url, degraded));
  }
  return roots;
}

function count(nodes: ImportNode[]): number {
  return nodes.reduce((sum, n) => sum + 1 + count(n.children), 0);
}
function survey(nodes: ImportNode[], degraded: Degraded) {
  for (const n of nodes) {
    n.body?.(
      () => 'page',
      () => '/',
      degraded,
    );
    survey(n.children, degraded);
  }
}
function plan(format: ImportPlan['format'], roots: ImportNode[], files: number): ImportPlan {
  if (!roots.length) throw new ImportError('There are no Outline documents in that file.');
  const degraded = noneDegraded();
  survey(roots, degraded);
  return { format, roots, pages: count(roots), files, degraded };
}

function parseJson(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ImportError(`${name} isn't valid JSON.`);
  }
}
const isCollection = (v: unknown): v is Collection =>
  !!v && typeof v === 'object' && 'documents' in v && typeof (v as Collection).documents === 'object';

/** Reads an Outline export: a `.zip` in either format, a single `.md`, or one collection's `.json`. */
export function readExport(name: string, data: Uint8Array): ImportPlan {
  if (DOC.test(name)) return plan('markdown', fromMarkdownFiles([[name, strFromU8(data)]]), 0);
  if (/\.json$/i.test(name)) {
    const v = parseJson(strFromU8(data), name);
    if (!isCollection(v)) throw new ImportError(`${name} isn't an Outline collection export.`);
    return plan('json', fromCollections([v]), 0);
  }
  let entries: Record<string, Uint8Array>;
  let files = 0;
  try {
    entries = unzipSync(data, {
      // Only documents are read; images and attachments are counted and left in the zip.
      filter: (f) => {
        if (f.name.endsWith('/') || f.name.startsWith('__MACOSX/')) return false;
        const doc = DOC.test(f.name) || /^[^/]+\.json$/i.test(f.name);
        // Hidden files (`.DS_Store`) aren't anything someone would miss.
        if (!doc && !basename(f.name).startsWith('.')) files++;
        return doc;
      },
    });
  } catch {
    throw new ImportError('That file isn’t a zip, Markdown or JSON export from Outline.');
  }
  const names = Object.keys(entries);
  const collections = names
    .filter((n) => /\.json$/i.test(n) && n !== 'metadata.json')
    .map((n) => parseJson(strFromU8(entries[n]), n))
    .filter(isCollection);
  if (collections.length) return plan('json', fromCollections(collections), files);
  const docs = names.filter((n) => DOC.test(n)).map((n): [string, string] => [n, strFromU8(entries[n])]);
  return plan('markdown', fromMarkdownFiles(docs), files);
}
