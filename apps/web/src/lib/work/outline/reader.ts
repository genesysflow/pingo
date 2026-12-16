// Outline exports → an import plan: the page tree, and for each page a way to build its document once the new
// pages' ids are known (links between documents need them). Reads both export formats Outline offers:
//
// - JSON: `metadata.json` plus one `<Collection>.json` per collection, each `{ collection, documents,
//   attachments }`. Documents carry ProseMirror JSON in `data`; `collection.documentStructure` gives the order.
// - Markdown: one folder per collection, `Parent.md` beside a `Parent/` folder of its children.
//
// A lone `.md` file or a collection `.json` works too (without their images and attachments, which only a zip
// carries). Files of the zip that some document uses come along as assets; the rest are counted and dropped.
import type { JSONContent } from '@tiptap/core';
import { strFromU8, unzipSync } from 'fflate';
import { MAX_FILE, typeFor, type PageFile } from '../file-types';
import {
  fromMarkdown,
  fromOutline,
  noneDegraded,
  type ConvertContext,
  type Degraded,
  type OutlineNode,
} from './convert';

/** What building a page's document needs from the import run. */
export interface BodyContext {
  /** Another node's new page id, by key. */
  page: (key: string) => string | undefined;
  url: (id: string) => string;
  /** An asset's uploaded file, by path in the zip; `undefined` when it didn't upload. */
  file: (path: string) => PageFile | undefined;
  degraded: Degraded;
}
export interface ImportNode {
  key: string;
  title: string;
  icon?: string;
  body?: (c: BodyContext) => JSONContent;
  children: ImportNode[];
}
/** A file of the zip that a document uses: an image or an attachment, to upload before the documents. */
export interface Asset {
  path: string;
  name: string;
  type: string;
  size: number;
  /** Empty for a file over `MAX_FILE`: it can't be stored, so it isn't decompressed either. */
  data: Uint8Array;
}
export interface ImportPlan {
  format: 'json' | 'markdown';
  roots: ImportNode[];
  pages: number;
  /** The zip's files that documents use, by path. */
  assets: Map<string, Asset>;
  /** Other files in the zip that aren't documents: nothing points at them, so they stay behind. */
  unused: number;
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
  /** By attachment id; `key` is the file's path in the zip. */
  attachments?: Record<string, { id?: string; key?: string; name?: string; contentType?: string }>;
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

/** The zip's files that aren't documents, by path; JSON exports add names and types from their metadata. */
type Files = Map<string, { name: string; type: string; size: number }>;

function ctxFor(
  resolve: (ref: string) => string | undefined,
  resolveFile: (ref: string) => string | undefined,
  c: BodyContext,
): ConvertContext {
  return {
    page: (ref) => {
      const key = resolve(ref);
      return key ? c.page(key) : undefined;
    },
    url: c.url,
    file: (ref) => {
      const path = resolveFile(ref);
      return path ? c.file(path) : undefined;
    },
    degraded: c.degraded,
  };
}
/** A reference's path, decoded, without query or fragment; `undefined` for anything that isn't a plain path. */
function refPath(ref: string): string | undefined {
  const r = ref.trim();
  if (!r || r.startsWith('#') || r.startsWith('data:')) return undefined;
  try {
    return decodeURI(r.split(/[?#]/)[0]);
  } catch {
    return undefined;
  }
}

function fromCollections(collections: Collection[], files: Files): ImportNode[] {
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
  // Images and attachments point at `/api/attachments.redirect?id=<id>` (on a public bucket, at a URL ending in
  // the file's key); the export puts each file at its key.
  const keyById = new Map<string, string>();
  for (const c of collections)
    for (const [id, a] of Object.entries(c.attachments ?? {})) {
      if (!a?.key || !files.has(a.key)) continue;
      keyById.set(a.id ?? id, a.key);
      const f = files.get(a.key)!;
      if (a.name) f.name = a.name;
      if (a.contentType) f.type = a.contentType;
    }
  const keys = [...files.keys()];
  const resolveFile = (ref: string) => {
    const id = ref.match(/\/api\/attachments\.redirect\?(?:[^#]*&)?id=([\w-]+)/)?.[1];
    if (id) return keyById.get(id);
    const path = refPath(ref);
    if (!path) return undefined;
    const bare = path.replace(/^\/+/, '');
    return files.has(bare) ? bare : keys.find((k) => path.endsWith(`/${k}`));
  };
  return collections.map((c, ci) => {
    const docs = c.documents ?? {};
    const made = new Map<string, ImportNode>();
    const node = (d: OutlineDoc): ImportNode => {
      const n: ImportNode = {
        key: d.id,
        title: clampTitle(d.title ?? '') || 'Untitled',
        icon: emojiIcon(d.icon ?? d.emoji),
        body: (bc) => fromOutline(d.data, ctxFor(resolve, resolveFile, bc)),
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
      body: data ? (bc) => fromOutline(data, ctxFor(resolve, resolveFile, bc)) : undefined,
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

function fromMarkdownFiles(docs: [string, string][], files: Files): ImportNode[] {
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
  for (const [path, md] of docs) {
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
    // Images and attachments are relative to the document (`uploads/…`, `./uploads/…`, `public/…`). Exports
    // edited by hand may make them relative to a folder above it, so those are tried too.
    const resolveFile = (ref: string) => {
      if (/^[a-z][\w+.-]*:/i.test(ref.trim())) return undefined;
      const target = refPath(ref);
      if (!target || DOC.test(target)) return undefined;
      if (target.startsWith('/')) {
        const bare = normalize(target);
        return files.has(bare) ? bare : undefined;
      }
      for (let dir = dirname(path); ; dir = dirname(dir)) {
        const p = normalize(`${dir}/${target}`);
        if (files.has(p)) return p;
        if (!dir) return undefined;
      }
    };
    n.body = (bc) => fromMarkdown(md, n.title, ctxFor(resolve, resolveFile, bc));
  }
  return roots;
}

function count(nodes: ImportNode[]): number {
  return nodes.reduce((sum, n) => sum + 1 + count(n.children), 0);
}
/** Every stored-file id in a document's image and file blocks. */
function fileIds(n: JSONContent, out: Set<string>) {
  if ((n.type === 'image' || n.type === 'file') && typeof n.attrs?.file === 'string') out.add(n.attrs.file);
  n.content?.forEach((c) => fileIds(c, out));
}
/** Converts every document once with every link and file resolved: what would degrade, and which files end up in
 *  a block (the survey's file ids are zip paths). A file the converter resolved but then had to turn into a
 *  placeholder (in a heading, table cell or callout) isn't used, so it isn't uploaded. */
function survey(nodes: ImportNode[], c: BodyContext, used: Set<string>) {
  for (const n of nodes) {
    const body = n.body?.(c);
    if (body) fileIds(body, used);
    survey(n.children, c, used);
  }
}
function plan(format: ImportPlan['format'], roots: ImportNode[], files: Files): ImportPlan {
  if (!roots.length) throw new ImportError('There are no Outline documents in that file.');
  const degraded = noneDegraded();
  const used = new Set<string>();
  survey(
    roots,
    {
      page: () => 'page',
      url: () => '/',
      file: (path) => {
        const f = files.get(path)!;
        return { file: path, name: f.name, size: f.size, type: f.type };
      },
      degraded,
    },
    used,
  );
  const assets = new Map<string, Asset>();
  for (const path of used) {
    const f = files.get(path)!;
    assets.set(path, { path, name: f.name, type: f.type, size: f.size, data: new Uint8Array() });
  }
  return { format, roots, pages: count(roots), assets, unused: files.size - assets.size, degraded };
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
  const none: Files = new Map();
  if (DOC.test(name)) return plan('markdown', fromMarkdownFiles([[name, strFromU8(data)]], none), none);
  if (/\.json$/i.test(name)) {
    const v = parseJson(strFromU8(data), name);
    if (!isCollection(v)) throw new ImportError(`${name} isn't an Outline collection export.`);
    return plan('json', fromCollections([v], none), none);
  }
  // Two passes over the zip: the documents first, noting the other files' names and sizes, then only the files a
  // document uses (and file storage would take). Unused files are never decompressed.
  const isJson = (n: string) => /^[^/]+\.json$/i.test(n);
  const files: Files = new Map();
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(data, {
      filter: (f) => {
        // Hidden files (`.DS_Store`) and macOS resource forks aren't anything someone would miss.
        if (f.name.endsWith('/') || f.name.startsWith('__MACOSX/') || basename(f.name).startsWith('.'))
          return false;
        if (DOC.test(f.name) || isJson(f.name)) return true;
        files.set(f.name, { name: basename(f.name), type: typeFor(f.name), size: f.originalSize });
        return false;
      },
    });
  } catch {
    throw new ImportError('That file isn’t a zip, Markdown or JSON export from Outline.');
  }
  const names = Object.keys(entries);
  const collections = names
    .filter((n) => isJson(n) && n !== 'metadata.json')
    .map((n) => parseJson(strFromU8(entries[n]), n))
    .filter(isCollection);
  const docs = names.filter((n) => DOC.test(n)).map((n): [string, string] => [n, strFromU8(entries[n])]);
  const result = collections.length
    ? plan('json', fromCollections(collections, files), files)
    : plan('markdown', fromMarkdownFiles(docs, files), files);
  const wanted = new Set([...result.assets.values()].filter((a) => a.size <= MAX_FILE).map((a) => a.path));
  if (wanted.size) {
    let bytes: Record<string, Uint8Array>;
    try {
      bytes = unzipSync(data, { filter: (f) => wanted.has(f.name) });
    } catch {
      throw new ImportError('The images and attachments in that zip couldn’t be read.');
    }
    for (const [path, d] of Object.entries(bytes)) {
      const a = result.assets.get(path)!;
      a.data = d;
      a.size = d.length;
    }
  }
  return result;
}
