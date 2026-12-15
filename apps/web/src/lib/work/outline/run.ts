// Runs an import plan against the server in three passes: the whole page tree first (in batches, under one new
// root page, so a bad import is one delete), then the images and attachments the documents use, then each page's
// document, because links between documents need the new pages' ids and images their stored files. A file or
// page that fails is reported and the rest carry on; a file that didn't upload becomes a placeholder.
import type { JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { PageFile } from '../file-types';
import { doc, noneDegraded, textOnly, type Degraded } from './convert';
import type { Asset, ImportNode, ImportPlan } from './reader';

export interface NewPageItem {
  title: string;
  icon?: string;
  parent?: string;
  within?: number;
}
export interface ImportBackend {
  /** `imports.pages`: at most `BATCH` items, returning their ids in order. */
  createPages(items: NewPageItem[]): Promise<string[]>;
  /** `imports.content` for one page. */
  seed(page: string, update: Uint8Array): Promise<void>;
  /** `pages.remove`: takes the subtree with it. */
  remove(page: string): Promise<unknown>;
  /** `imports.uploadUrls`: `count` (at most `UPLOAD_BATCH`) one-use upload URLs. */
  uploadUrls(count: number): Promise<string[]>;
  /** Stores one file through an upload URL, returning its storage id. */
  upload(url: string, asset: Asset): Promise<string>;
  url(page: string): string;
}
export interface Progress {
  phase: 'pages' | 'files' | 'content';
  done: number;
  total: number;
}
export interface ImportResult {
  root: string;
  pages: number;
  /** Images and attachments stored. */
  files: number;
  /** Files that didn't upload (or were over the size limit): placeholders now. */
  filesFailed: { name: string; error: string }[];
  failed: { title: string; error: string }[];
  degraded: Degraded;
  /** Documents that didn't fit the page schema even after conversion, imported as plain text. */
  plain: number;
}

/** Creating the tree failed part way (a limit, access). `cleaned`: the pages made so far were removed again. */
export class TreeFailed extends Error {
  constructor(
    readonly reason: unknown,
    readonly cleaned: boolean,
  ) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

export const BATCH = 100;
/** `imports.uploadUrls` per call (the server's `MAX_UPLOADS`). */
export const UPLOAD_BATCH = 50;
/** What file storage takes in one upload. */
export const MAX_FILE = 100 * 1024 * 1024;
/** Uploads at once: enough to hide latency, few enough not to swamp a small server. */
const PARALLEL = 3;
/** The field the page editor binds its document to (pingo-live's `FIELD`). */
const FIELD = 'default';

/** The Yjs update a page editor would have written for `json`, or plain text if it doesn't fit the schema. */
export function encode(schema: Schema, json: JSONContent): { update: Uint8Array; plain: boolean } {
  let plain = false;
  try {
    schema.nodeFromJSON(json).check();
  } catch {
    json = textOnly(json);
    plain = true;
  }
  return { update: Y.encodeStateAsUpdate(prosemirrorJSONToYDoc(schema, json, FIELD)), plain };
}

export async function runImport(
  plan: ImportPlan,
  rootTitle: string,
  schema: Schema,
  api: ImportBackend,
  progress: (p: Progress) => void = () => {},
): Promise<ImportResult> {
  // Pre-order, so every parent comes before its children.
  const flat: { node: ImportNode; parent: number }[] = [];
  const visit = (nodes: ImportNode[], parent: number) => {
    for (const node of nodes) {
      const at = flat.push({ node, parent }) - 1;
      visit(node.children, at);
    }
  };
  const root: ImportNode = { key: '', title: rootTitle, icon: '📥', children: plan.roots };
  visit([root], -1);

  const ids: string[] = [];
  try {
    for (let start = 0; start < flat.length; start += BATCH) {
      const batch = flat.slice(start, start + BATCH).map(({ node, parent }): NewPageItem => ({
        title: node.title,
        ...(node.icon ? { icon: node.icon } : {}),
        ...(parent < 0 ? {} : parent >= start ? { within: parent - start } : { parent: ids[parent] }),
      }));
      ids.push(...(await api.createPages(batch)));
      progress({ phase: 'pages', done: ids.length, total: flat.length });
    }
  } catch (e) {
    // An empty half-tree helps nobody, and a retry would add a second one: take back what was made.
    let cleaned = ids.length === 0;
    if (ids.length)
      await api.remove(ids[0]).then(
        () => (cleaned = true),
        () => {},
      );
    throw new TreeFailed(e, cleaned);
  }

  const files = new Map<string, PageFile>();
  const filesFailed: ImportResult['filesFailed'] = [];
  const assets = [...plan.assets.values()];
  const todo = assets.filter((a) => {
    if (a.size <= MAX_FILE) return true;
    filesFailed.push({ name: a.name, error: 'Over the 100 MB limit for a file.' });
    return false;
  });
  if (todo.length) progress({ phase: 'files', done: 0, total: todo.length });
  let done = 0;
  for (let start = 0; start < todo.length; start += UPLOAD_BATCH) {
    const batch = todo.slice(start, start + UPLOAD_BATCH);
    let urls: string[];
    try {
      urls = await api.uploadUrls(batch.length);
    } catch (e) {
      // No upload URLs (access, limits) means none for the rest either.
      const error = e instanceof Error ? e.message : String(e);
      for (const a of todo.slice(start)) filesFailed.push({ name: a.name, error });
      break;
    }
    let next = 0;
    const worker = async () => {
      while (next < batch.length) {
        const i = next++;
        const a = batch[i];
        try {
          const id = await api.upload(urls[i], a);
          files.set(a.path, { file: id, name: a.name, size: a.size, type: a.type });
        } catch (e) {
          filesFailed.push({ name: a.name, error: e instanceof Error ? e.message : String(e) });
        }
        progress({ phase: 'files', done: ++done, total: todo.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, batch.length) }, worker));
  }

  const byKey = new Map(flat.map((f, i) => [f.node.key, ids[i]]));
  const degraded = noneDegraded();
  const failed: ImportResult['failed'] = [];
  let plain = 0;
  const date = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  for (let i = 0; i < flat.length; i++) {
    const { node } = flat[i];
    try {
      const json =
        i === 0
          ? doc([
              {
                type: 'paragraph',
                content: [{ type: 'text', text: `Imported from Outline on ${date}: ${plan.pages} pages.` }],
              },
            ])
          : node.body?.({ page: (key) => byKey.get(key), url: api.url, file: (p) => files.get(p), degraded });
      if (json) {
        const out = encode(schema, json);
        if (out.plain) plain++;
        await api.seed(ids[i], out.update);
      }
    } catch (e) {
      failed.push({ title: node.title, error: e instanceof Error ? e.message : String(e) });
    }
    progress({ phase: 'content', done: i + 1, total: flat.length });
  }
  return {
    root: ids[0],
    pages: flat.length - 1,
    files: files.size,
    filesFailed,
    failed,
    degraded,
    plain,
  };
}
