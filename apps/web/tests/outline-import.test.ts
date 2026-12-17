import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import * as Y from 'yjs';
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import type { JSONContent } from '@tiptap/core';
import {
  fromMarkdown,
  fromOutline,
  noneDegraded,
  type ConvertContext,
  type OutlineNode,
} from '../src/lib/work/outline/convert';
import { ImportError, readExport, type BodyContext, type ImportNode } from '../src/lib/work/outline/reader';
import {
  TreeFailed,
  encode,
  runImport,
  type ImportBackend,
  type NewPageItem,
} from '../src/lib/work/outline/run';
import { MAX_FILE, type PageFile } from '../src/lib/work/file-types';
import { pageSchema } from '../src/lib/work/editor.svelte';

const ctx = (pages: Record<string, string> = {}, files: Record<string, PageFile> = {}): ConvertContext => ({
  page: (ref) => pages[ref],
  url: (id) => `/s/sp/p/${id}`,
  file: (ref) => files[ref],
  degraded: noneDegraded(),
});
const bodyCtx = (page: (key: string) => string | undefined, file: BodyContext['file'] = () => undefined) => ({
  page,
  url: (id: string) => `/s/sp/p/${id}`,
  file,
  degraded: noneDegraded(),
});
const types = (j: JSONContent): string[] => (j.content ?? []).map((n) => n.type!);
const t = (text: string, marks?: OutlineNode['marks']): OutlineNode => ({
  type: 'text',
  text,
  ...(marks ? { marks } : {}),
});
const p = (...content: OutlineNode[]): OutlineNode => ({ type: 'paragraph', content });

// An Outline document using most of its node types, as its JSON export writes them.
const outlineDoc: OutlineNode = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [t('Goals')] },
    p(
      t('Ship '),
      t('boards', [{ type: 'strong' }]),
      t(' and see '),
      t('the spec', [{ type: 'link', attrs: { href: '/doc/spec-AbC123' } }]),
    ),
    {
      type: 'checkbox_list',
      content: [
        { type: 'checkbox_item', attrs: { checked: true }, content: [p(t('Draft'))] },
        { type: 'checkbox_item', attrs: { checked: false }, content: [p(t('Review'))] },
      ],
    },
    { type: 'ordered_list', attrs: { order: 3 }, content: [{ type: 'list_item', content: [p(t('third'))] }] },
    {
      type: 'container_notice',
      attrs: { style: 'warning' },
      content: [{ type: 'heading', attrs: { level: 3 }, content: [t('Careful')] }, p(t('It bites'))],
    },
    { type: 'container_toggle', content: [p(t('More')), p(t('Hidden detail'))] },
    { type: 'code_fence', attrs: { language: 'rust' }, content: [t('fn main() {}')] },
    p({ type: 'mention', attrs: { type: 'user', label: 'Ann', modelId: 'u1' } }, t(' and '), {
      type: 'mention',
      attrs: { type: 'document', label: 'Spec', modelId: 'doc-spec' },
    }),
    p({ type: 'image', attrs: { src: '/api/attachments.redirect?id=1', alt: 'Diagram' } }),
    {
      type: 'table',
      content: [
        {
          type: 'tr',
          content: [
            { type: 'th', content: [p(t('Name'))] },
            { type: 'th', content: [p(t('Owner'))] },
          ],
        },
        {
          type: 'tr',
          content: [
            { type: 'td', content: [p(t('Boards'))] },
            { type: 'td', content: [p(t('Ann'))] },
          ],
        },
      ],
    },
    { type: 'hr' },
    { type: 'mystery_block', content: [t('kept text')] },
  ],
};

describe('Outline JSON documents', () => {
  it('map onto the page schema, degrading what has no counterpart', () => {
    const c = ctx({ '/doc/spec-AbC123': 'page-spec', 'doc-spec': 'page-spec' });
    const json = fromOutline(outlineDoc, c);
    expect(types(json)).toEqual([
      'heading',
      'paragraph',
      'taskList',
      'orderedList',
      'callout',
      'details',
      'codeBlock',
      'paragraph',
      'paragraph',
      'table',
      'horizontalRule',
      'paragraph',
    ]);
    const [, intro, tasks, ordered, callout, details, code, mentions, image, table] = json.content!;
    expect(intro.content![1]).toMatchObject({ text: 'boards', marks: [{ type: 'bold' }] });
    // A link to another imported document becomes its page's chip.
    expect(intro.content![3]).toEqual({ type: 'pageRef', attrs: { id: 'page-spec', label: '' } });
    expect(tasks.content!.map((i) => i.attrs!.checked)).toEqual([true, false]);
    expect(ordered.attrs).toEqual({ start: 3 });
    expect(callout.attrs!.emoji).toBe('⚠️');
    expect(types(callout)).toEqual(['heading', 'paragraph']);
    expect(details.content![0]).toMatchObject({ type: 'detailsSummary', content: [{ text: 'More' }] });
    expect(code).toMatchObject({ attrs: { language: 'rust' }, content: [{ text: 'fn main() {}' }] });
    // People keep their display name without a local ID; a document mention becomes a page chip.
    expect(mentions.content).toEqual([
      { type: 'mention', attrs: { label: 'Ann' } },
      { type: 'text', text: ' and ' },
      { type: 'pageRef', attrs: { id: 'page-spec', label: '' } },
    ]);
    expect(image.content).toEqual([{ type: 'text', text: '[Image: Diagram]' }]);
    expect(table.content!.map((row) => types(row))).toEqual([
      ['tableHeader', 'tableHeader'],
      ['tableCell', 'tableCell'],
    ]);
    expect(table.content![1].content![1].content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Ann' }] },
    ]);
    expect(c.degraded).toMatchObject({ images: 1, tables: 0, mentions: 1, unknown: 1 });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });

  it('keep outside links, and drop links with unsafe schemes', () => {
    const json = fromOutline(
      p(
        t('docs', [{ type: 'link', attrs: { href: 'https://example.com/a' } }]),
        t(' and '),
        t('trap', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]),
      ),
      ctx(),
    );
    expect(json.content![0].content).toEqual([
      { type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }] },
      { type: 'text', text: ' and ' },
      { type: 'text', text: 'trap' },
    ]);
  });

  it('fit the editor schema exactly, through the same Yjs encoding the editor uses', () => {
    const schema = pageSchema();
    const json = fromOutline(outlineDoc, ctx({ 'doc-spec': 'page-spec' }));
    const { update, plain } = encode(schema, json);
    expect(plain).toBe(false);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    const back = yXmlFragmentToProsemirrorJSON(ydoc.getXmlFragment('default'));
    expect(schema.nodeFromJSON(back).textContent).toContain('Hidden detail');
    expect(schema.nodeFromJSON(back).textContent).toContain('kept text');
  });

  it('fall back to text when a document still breaks the schema', () => {
    const { update, plain } = encode(pageSchema(), {
      type: 'doc',
      content: [
        { type: 'bulletList', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'loose' }] }] },
      ],
    });
    expect(plain).toBe(true);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    expect(JSON.stringify(yXmlFragmentToProsemirrorJSON(ydoc.getXmlFragment('default')))).toContain('loose');
  });
});

describe('Outline markdown', () => {
  it('reads checklists, notices, toggles and links, and drops the repeated title', () => {
    const md = [
      '# Plan',
      '',
      'See [the spec](Plan/Spec.md) and @[Ann](mention://1/user/2).',
      '',
      '- [x] Draft',
      '- [ ] Review &amp; ship',
      '',
      ':::info',
      'Heads up',
      ':::',
      '',
      '+++ Details',
      'Hidden',
      '+++',
      '',
      '```',
      ':::not a notice',
      '```',
      '',
      '![shot](uploads/a.png)',
    ].join('\n');
    const c = ctx({ 'Plan/Spec.md': 'page-spec' });
    const json = fromMarkdown(md, 'Plan', c);
    expect(types(json)).toEqual(['paragraph', 'taskList', 'callout', 'details', 'codeBlock', 'paragraph']);
    expect(json.content![0].content).toEqual([
      { type: 'text', text: 'See ' },
      { type: 'pageRef', attrs: { id: 'page-spec', label: '' } },
      { type: 'text', text: ' and ' },
      { type: 'mention', attrs: { label: 'Ann' } },
      { type: 'text', text: '.' },
    ]);
    expect(json.content![1].content![1].content![0].content).toEqual([
      { type: 'text', text: 'Review & ship' },
    ]);
    expect(json.content![2].attrs!.emoji).toBe('ℹ️');
    expect(json.content![3].content![0].content).toEqual([{ type: 'text', text: 'Details' }]);
    expect(json.content![4].content).toEqual([{ type: 'text', text: ':::not a notice' }]);
    expect(c.degraded).toMatchObject({ images: 1, mentions: 1 });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });
});

const titles = (nodes: ImportNode[]): unknown[] =>
  nodes.map((n) => (n.children.length ? [n.title, titles(n.children)] : n.title));

describe('Outline exports', () => {
  it('read the JSON format: collections, document order and nesting', () => {
    const collection = {
      collection: {
        id: 'c1',
        name: 'Engineering',
        icon: 'academicCap',
        documentStructure: [
          { id: 'd2', children: [{ id: 'd3', children: [] }] },
          { id: 'd1', children: [] },
        ],
      },
      documents: {
        d1: {
          id: 'd1',
          urlId: 'AAA111',
          title: 'Onboarding',
          icon: '🎉',
          data: { type: 'doc', content: [p(t('Welcome'))] },
        },
        d2: {
          id: 'd2',
          urlId: 'BBB222',
          title: 'Architecture',
          data: {
            type: 'doc',
            content: [
              p(
                t('see', [
                  { type: 'link', attrs: { href: 'https://wiki.example.com/doc/onboarding-AAA111' } },
                ]),
              ),
            ],
          },
        },
        d3: {
          id: 'd3',
          urlId: 'CCC333',
          title: 'Storage',
          parentDocumentId: 'd2',
          data: { type: 'doc', content: [] },
        },
        // A draft the structure doesn't list still comes, under its parent.
        d4: { id: 'd4', title: 'Draft', parentDocumentId: 'd2', data: { type: 'doc', content: [] } },
      },
      attachments: {},
    };
    const zip = zipSync({
      'metadata.json': strToU8(JSON.stringify({ exportVersion: 1 })),
      'Engineering.json': strToU8(JSON.stringify(collection)),
      'uploads/x/y/diagram.png': new Uint8Array([1, 2, 3]),
    });
    const plan = readExport('export.zip', zip);
    expect(plan.format).toBe('json');
    expect(plan.pages).toBe(5);
    // Nothing points at the zip's one file: it stays behind.
    expect(plan.assets.size).toBe(0);
    expect(plan.unused).toBe(1);
    expect(titles(plan.roots)).toEqual([
      ['Engineering', [['Architecture', ['Storage', 'Draft']], 'Onboarding']],
    ]);
    const [eng] = plan.roots;
    expect(eng.icon).toBeUndefined(); // Outline's own icon names don't carry over
    expect(eng.children[1].icon).toBe('🎉');
    const body = eng.children[0].body!(bodyCtx((key) => ({ d1: 'page-1' })[key]));
    expect(body.content![0].content![0]).toEqual({ type: 'pageRef', attrs: { id: 'page-1', label: '' } });
  });

  it('read the Markdown format: folders hold a page’s children', () => {
    const zip = zipSync({
      'Handbook/Benefits.md': strToU8('# Benefits\n\nSee [Leave](Benefits/Leave.md)'),
      'Handbook/Benefits/Leave.md': strToU8('# Leave\n\n25 days'),
      'Handbook/Welcome.md': strToU8('Hi'),
      'Handbook/uploads/pic.png': new Uint8Array([1]),
    });
    const plan = readExport('Handbook.zip', zip);
    expect(plan.format).toBe('markdown');
    expect(titles(plan.roots)).toEqual([['Handbook', [['Benefits', ['Leave']], 'Welcome']]]);
    const benefits = plan.roots[0].children[0];
    const body = benefits.body!(
      bodyCtx((key) => (key === 'Handbook/Benefits/Leave' ? 'page-leave' : undefined)),
    );
    expect(body.content![0].content![1]).toEqual({ type: 'pageRef', attrs: { id: 'page-leave', label: '' } });
    expect(readExport('Notes.md', strToU8('# Notes\n\nhello')).roots[0].title).toBe('Notes');
  });

  it('refuse files that aren’t Outline exports', () => {
    expect(() => readExport('photo.zip', new Uint8Array([1, 2, 3]))).toThrow(ImportError);
    expect(() => readExport('empty.zip', zipSync({ 'a.png': new Uint8Array([1]) }))).toThrow(ImportError);
    expect(() => readExport('x.json', strToU8('{"hello":1}'))).toThrow(ImportError);
  });
});

describe('running an import', () => {
  it('creates the tree in batches under one root, then fills each page', async () => {
    // 150 documents in one collection: two batches, the second nesting under pages of the first.
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 150; i++) files[`Big/Doc ${String(i).padStart(3, '0')}.md`] = strToU8(`Body ${i}`);
    const plan = readExport('big.zip', zipSync(files));
    const batches: NewPageItem[][] = [];
    const seeded = new Map<string, Uint8Array>();
    let next = 0;
    const result = await runImport(plan, 'Imported from Outline', pageSchema(), {
      async createPages(items) {
        batches.push(items);
        return items.map(() => `pg${next++}`);
      },
      async seed(page, update) {
        if (page === 'pg5') throw new Error('boom');
        seeded.set(page, update);
      },
      url: (id) => `/s/sp/p/${id}`,
      remove: async () => {},
      uploadUrls: async () => [],
      upload: async () => '',
    });
    expect(batches.map((b) => b.length)).toEqual([100, 52]);
    expect(batches[0][0]).toEqual({ title: 'Imported from Outline', icon: '📥' });
    expect(batches[0][1]).toEqual({ title: 'Big', within: 0 });
    expect(batches[0][2]).toEqual({ title: 'Doc 000', within: 1 });
    // A parent created by an earlier batch is named by id.
    expect(batches[1][0]).toEqual({ title: 'Doc 098', parent: 'pg1' });
    expect(result).toMatchObject({ root: 'pg0', pages: 151, failed: [{ title: 'Doc 003', error: 'boom' }] });
    // The root page says what came in; the folder page has no document of its own.
    expect(seeded.has('pg0')).toBe(true);
    expect(seeded.has('pg1')).toBe(false);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, seeded.get('pg2')!);
    expect(JSON.stringify(yXmlFragmentToProsemirrorJSON(ydoc.getXmlFragment('default')))).toContain('Body 0');
  });

  it('takes back a half-made tree when a batch is refused', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 150; i++) files[`Big/Doc ${i}.md`] = strToU8('x');
    const plan = readExport('big.zip', zipSync(files));
    const removed: string[] = [];
    let calls = 0;
    const run = runImport(plan, 'Imported from Outline', pageSchema(), {
      async createPages(items) {
        if (calls++) throw new Error('A space holds up to 1000 pages; this import would go over');
        return items.map((_, i) => `pg${i}`);
      },
      seed: async () => {},
      url: (id) => id,
      remove: async (page) => void removed.push(page),
      uploadUrls: async () => [],
      upload: async () => '',
    });
    await expect(run).rejects.toMatchObject({ cleaned: true, message: /1000 pages/ });
    await expect(run).rejects.toBeInstanceOf(TreeFailed);
    expect(removed).toEqual(['pg0']);
  });
});

describe('a real Outline Markdown export', () => {
  // Shaped like the zips Outline exports (and keeps in its own test fixtures): a `# Title` line, `\` for an empty
  // paragraph, `!!placeholders!!` from templates, `*` bullets, aligned tables, absolute `/doc/…` links.
  it('loses the quirks and keeps the content', () => {
    const md = [
      '# Meeting Notes',
      '',
      '## Agenda ',
      '',
      '* !!Add agenda items…!!',
      '',
      '\\',
      '',
      '- [ ] !!For next time…!!',
      '',
      'Check out our [roadmap](/doc/roadmap-pGIdT6co6u) and [Google](https://google.com).',
      '',
      '| **Phone** | **Stock** |',
      '|:--- | ---:|',
      '| P30 | Out |',
      '',
      '```js',
      '!!not a placeholder!!',
      '```',
    ].join('\n');
    const c = ctx();
    const json = fromMarkdown(md, 'Meeting Notes', c);
    expect(types(json)).toEqual(['heading', 'bulletList', 'taskList', 'paragraph', 'table', 'codeBlock']);
    expect(JSON.stringify(json)).not.toContain('!!Add');
    expect(json.content![1].content![0].content![0].content).toEqual([
      { type: 'text', text: 'Add agenda items…' },
    ]);
    // A link into the old Outline becomes text; an outside link stays.
    expect(json.content![3].content).toEqual([
      { type: 'text', text: 'Check out our ' },
      { type: 'text', text: 'roadmap' },
      { type: 'text', text: ' and ' },
      { type: 'text', text: 'Google', marks: [{ type: 'link', attrs: { href: 'https://google.com' } }] },
      { type: 'text', text: '.' },
    ]);
    // Header cells keep their bold, and columns their alignment.
    expect(json.content![4].content!.map((row) => types(row))).toEqual([
      ['tableHeader', 'tableHeader'],
      ['tableCell', 'tableCell'],
    ]);
    expect(json.content![4].content![0].content![0].content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Phone', marks: [{ type: 'bold' }] }] },
    ]);
    expect(json.content![4].content![1].content!.map((c) => c.attrs)).toEqual([
      { align: 'left' },
      { align: 'right' },
    ]);
    expect(json.content![5].content).toEqual([{ type: 'text', text: '!!not a placeholder!!' }]);
    expect(c.degraded).toMatchObject({ links: 1, tables: 0 });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });
});

describe('tables', () => {
  it('come over as tables, with empty cells and short rows filled in', () => {
    const md = [
      '**Company details**',
      '',
      '| Field | Value |',
      '| --- | --- |',
      '| Company name (SRL) |  |',
      '| Contact email | contact@example.com |',
      '| Phone |',
    ].join('\n');
    const json = fromMarkdown(md, 'Startup', ctx());
    expect(types(json)).toEqual(['paragraph', 'table']);
    const rows = json.content![1].content!;
    expect(rows.map((r) => r.content!.length)).toEqual([2, 2, 2, 2]);
    expect(rows[1].content![1].content).toEqual([{ type: 'paragraph' }]);
    expect(rows[3].content![1]).toEqual({ type: 'tableCell', content: [{ type: 'paragraph' }] });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });

  it('keep spans, widths and alignment from Outline', () => {
    const json = fromOutline(
      {
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              {
                type: 'tr',
                content: [
                  {
                    type: 'th',
                    attrs: { colspan: 2, colwidth: [120, 200], alignment: 'center' },
                    content: [p(t('Both'))],
                  },
                ],
              },
              {
                type: 'tr',
                content: [
                  { type: 'td', attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: [p(t('A'))] },
                  {
                    type: 'td',
                    content: [
                      { type: 'bullet_list', content: [{ type: 'list_item', content: [p(t('B'))] }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      ctx(),
    );
    const [head, body] = json.content![0].content!;
    expect(head.content![0].attrs).toEqual({ align: 'center', colspan: 2, colwidth: [120, 200] });
    expect(body.content![0].attrs).toBeUndefined();
    // Cells hold blocks, so a list in a cell stays a list.
    expect(types(body.content![1])).toEqual(['bulletList']);
    expect(encode(pageSchema(), json).plain).toBe(false);
  });

  it('counts vertically merged cells when padding rows and ignores invalid spans', () => {
    const cell = { type: 'td', content: [p(t('Value'))] };
    const json = fromOutline(
      {
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              { type: 'tr', content: [{ ...cell, attrs: { rowspan: 2 } }, cell] },
              { type: 'tr', content: [{ ...cell, attrs: { rowspan: 9, colspan: 1.5 } }] },
            ],
          },
        ],
      },
      ctx(),
    );
    const rows = json.content![0].content!;
    expect(rows.map((r) => r.content!.length)).toEqual([2, 1]);
    expect(rows[0].content![0].attrs).toEqual({ rowspan: 2 });
    expect(rows[1].content![0].attrs).toBeUndefined();
    expect(encode(pageSchema(), json).plain).toBe(false);
  });

  it('remain editable inside a callout', () => {
    const c = ctx();
    const json = fromOutline(
      {
        type: 'doc',
        content: [
          {
            type: 'container_notice',
            attrs: { style: 'info' },
            content: [
              {
                type: 'table',
                content: [
                  {
                    type: 'tr',
                    content: [
                      { type: 'th', content: [p(t('Name'))] },
                      { type: 'th', content: [p(t('Owner'))] },
                    ],
                  },
                  {
                    type: 'tr',
                    content: [
                      { type: 'td', content: [p(t('Boards'))] },
                      { type: 'td', content: [p(t('Ann'))] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      c,
    );
    expect(types(json.content![0])).toEqual(['table']);
    expect(c.degraded.tables).toBe(0);
    expect(encode(pageSchema(), json).plain).toBe(false);
  });
});

const png: PageFile = { file: 'st-png', name: 'diagram.png', size: 3, type: 'image/png' };
const pdf: PageFile = { file: 'st-pdf', name: 'report.pdf', size: 12, type: 'application/pdf' };
const tiff: PageFile = { file: 'st-tiff', name: 'scan.tiff', size: 9, type: 'image/tiff' };
const IMG = '/api/attachments.redirect?id=img';
const img = (src: string, alt = ''): OutlineNode => ({ type: 'image', attrs: { src, alt } });

describe('images and attachments', () => {
  it('become image and file blocks, an image in a line splitting it', () => {
    const c = ctx(
      {},
      { [IMG]: png, '/api/attachments.redirect?id=pdf': pdf, '/api/attachments.redirect?id=tif': tiff },
    );
    const json = fromOutline(
      {
        type: 'doc',
        content: [
          p(t('Before '), img(IMG, 'Arch'), t(' after')),
          p(img(IMG)),
          {
            type: 'attachment',
            attrs: { href: '/api/attachments.redirect?id=pdf', title: 'report.pdf', size: 12 },
          },
          // An image browsers don't show inline comes as a file.
          p(img('/api/attachments.redirect?id=tif')),
        ],
      },
      c,
    );
    expect(types(json)).toEqual(['paragraph', 'image', 'paragraph', 'image', 'file', 'file']);
    expect(json.content![0].content).toEqual([{ type: 'text', text: 'Before ' }]);
    expect(json.content![1]).toEqual({
      type: 'image',
      attrs: { file: 'st-png', name: 'diagram.png', alt: 'Arch', size: 3 },
    });
    expect(json.content![2].content).toEqual([{ type: 'text', text: ' after' }]);
    expect(json.content![4]).toEqual({
      type: 'file',
      attrs: { file: 'st-pdf', name: 'report.pdf', size: 12, type: 'application/pdf' },
    });
    expect(json.content![5].attrs!.file).toBe('st-tiff');
    expect(c.degraded).toMatchObject({ images: 0, attachments: 0 });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });

  it('stay placeholders where blocks can’t go, or when the file isn’t there', () => {
    const c = ctx({}, { [IMG]: png });
    const json = fromOutline(
      {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [t('Title '), img(IMG, 'logo')] },
          { type: 'container_notice', attrs: { style: 'info' }, content: [p(img(IMG, 'inside'))] },
          {
            type: 'table',
            content: [{ type: 'tr', content: [{ type: 'td', content: [p(img(IMG, 'cell'))] }] }],
          },
          p(img('/api/attachments.redirect?id=gone', 'lost')),
          p(img('https://cdn.example.com/a.png', 'web')),
          { type: 'attachment', attrs: { href: '/api/attachments.redirect?id=gone', title: 'old.zip' } },
        ],
      },
      c,
    );
    expect(types(json)).toEqual(['heading', 'callout', 'table', 'paragraph', 'paragraph', 'paragraph']);
    expect(json.content![0].content).toEqual([
      { type: 'text', text: 'Title ' },
      { type: 'text', text: '[Image: logo]' },
    ]);
    expect(types(json.content![1])).toEqual(['image']);
    // Table cells hold blocks, so an image there is the image itself.
    expect(json.content![2].content![0].content![0].content).toEqual([
      { type: 'image', attrs: { file: 'st-png', name: 'diagram.png', alt: 'cell', size: 3 } },
    ]);
    // A missing file's Outline URL would lead nowhere here; an image on the web keeps its link.
    expect(json.content![3].content).toEqual([{ type: 'text', text: '[Image: lost]' }]);
    expect(json.content![4].content).toEqual([
      {
        type: 'text',
        text: '[Image: web]',
        marks: [{ type: 'link', attrs: { href: 'https://cdn.example.com/a.png' } }],
      },
    ]);
    expect(json.content![5].content).toEqual([{ type: 'text', text: '[Attachment: old.zip]' }]);
    expect(c.degraded).toMatchObject({ images: 3, attachments: 1 });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });

  it('come from a JSON export zip, found by attachment id or by key, with Outline’s names and types', () => {
    const collection = {
      collection: { id: 'c1', name: 'Eng', documentStructure: [{ id: 'd1', children: [] }] },
      documents: {
        d1: {
          id: 'd1',
          title: 'Design',
          data: {
            type: 'doc',
            content: [
              p(img('/api/attachments.redirect?id=a1', 'Arch')),
              { type: 'attachment', attrs: { href: '/api/attachments.redirect?id=a2', title: 'Spec' } },
              // A public bucket's URL ends in the key.
              p(img('https://bucket.s3.amazonaws.com/uploads/u/3/photo.jpg')),
            ],
          },
        },
      },
      attachments: {
        a1: { id: 'a1', key: 'uploads/u/1/arch', name: 'arch.png', contentType: 'image/png' },
        a2: { id: 'a2', key: 'uploads/u/2/spec.pdf', name: 'Spec v2.pdf', contentType: 'application/pdf' },
      },
    };
    const zip = zipSync({
      'Eng.json': strToU8(JSON.stringify(collection)),
      'uploads/u/1/arch': new Uint8Array([1, 2, 3]),
      'uploads/u/2/spec.pdf': new Uint8Array([4, 5]),
      'uploads/u/3/photo.jpg': new Uint8Array([6]),
      'uploads/u/4/unused.gif': new Uint8Array([7]),
      'uploads/.DS_Store': new Uint8Array([0]),
    });
    const plan = readExport('export.zip', zip);
    expect(
      [...plan.assets.values()].map(({ path, name, type, size }) => ({ path, name, type, size })),
    ).toEqual([
      { path: 'uploads/u/1/arch', name: 'arch.png', type: 'image/png', size: 3 },
      { path: 'uploads/u/2/spec.pdf', name: 'Spec v2.pdf', type: 'application/pdf', size: 2 },
      { path: 'uploads/u/3/photo.jpg', name: 'photo.jpg', type: 'image/jpeg', size: 1 },
    ]);
    expect(plan.unused).toBe(1);
    expect(plan.degraded).toMatchObject({ images: 0, attachments: 0 });
  });

  it('come from a Markdown export zip, relative to each document', () => {
    const zip = zipSync({
      'Wiki/Doc.md': strToU8(
        '# Doc\n\nLook: ![chart](./uploads/u/1/my%20chart.png)\n\n[report.pdf 12 kB](uploads/u/2/report.pdf)\n',
      ),
      'Wiki/uploads/u/1/my chart.png': new Uint8Array([1]),
      'Wiki/uploads/u/2/report.pdf': new Uint8Array([2, 2]),
      'Wiki/Doc/Child.md': strToU8('![](uploads/u/3/child.png) and ![](../uploads/u/1/my%20chart.png)'),
      'Wiki/Doc/uploads/u/3/child.png': new Uint8Array([3]),
      'Wiki/Other.md': strToU8('![](uploads/missing.png)'),
    });
    const plan = readExport('wiki.zip', zip);
    expect([...plan.assets.keys()].sort()).toEqual([
      'Wiki/Doc/uploads/u/3/child.png',
      'Wiki/uploads/u/1/my chart.png',
      'Wiki/uploads/u/2/report.pdf',
    ]);
    expect(plan.unused).toBe(0);
    expect(plan.degraded.images).toBe(1);
    const stored = (path: string): PageFile => {
      const a = plan.assets.get(path)!;
      return { file: `st:${a.name}`, name: a.name, size: a.size, type: a.type };
    };
    const doc = plan.roots[0].children[0];
    const body = doc.body!(bodyCtx(() => undefined, stored));
    expect(types(body)).toEqual(['paragraph', 'image', 'file']);
    expect(body.content![1].attrs).toMatchObject({ file: 'st:my chart.png', alt: 'chart' });
    expect(body.content![2].attrs).toMatchObject({ file: 'st:report.pdf', type: 'application/pdf', size: 2 });
    const child = doc.children[0].body!(bodyCtx(() => undefined, stored));
    expect(types(child)).toEqual(['image', 'paragraph', 'image']);
  });

  it('upload once each, in batches, before the documents that use them', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 120; i++) files[`W/uploads/${i}.png`] = new Uint8Array([i]);
    // Two documents share the first image; one points at a file that will fail, one at a file too big to send.
    files['W/A.md'] = strToU8(
      Array.from({ length: 120 }, (_, i) => `![](uploads/${i}.png)`).join('\n\n') +
        '\n\n![big](uploads/big.png)',
    );
    files['W/B.md'] = strToU8('![first](uploads/0.png)\n\n![bad](uploads/bad.png)');
    files['W/uploads/bad.png'] = new Uint8Array([9]);
    files['W/uploads/big.png'] = new Uint8Array([8]);
    const plan = readExport('w.zip', zipSync(files));
    expect(plan.assets.size).toBe(122);
    plan.assets.get('W/uploads/big.png')!.size = MAX_FILE + 1;

    const grants: number[] = [];
    const uploads: string[] = [];
    const seeded = new Map<string, Uint8Array>();
    const phases = new Set<string>();
    let next = 0;
    const api: ImportBackend = {
      createPages: async (items) => items.map(() => `pg${next++}`),
      seed: async (page, update) => void seeded.set(page, update),
      remove: async () => {},
      url: (id) => id,
      uploadUrls: async (count) => (grants.push(count), Array.from({ length: count }, (_, i) => `u${i}`)),
      async upload(_url, a) {
        if (a.name === 'bad.png') throw new Error('Upload failed');
        uploads.push(a.path);
        return `st:${a.name}`;
      },
    };
    const result = await runImport(plan, 'Imported', pageSchema(), api, (p) => phases.add(p.phase));
    expect(grants).toEqual([50, 50, 21]);
    expect(uploads.length).toBe(120);
    expect(new Set(uploads).size).toBe(120);
    expect(result.files).toBe(120);
    expect(result.filesFailed).toEqual([
      { name: 'big.png', error: 'Over the 100 MB limit for a file.' },
      { name: 'bad.png', error: 'Upload failed' },
    ]);
    expect([...phases]).toEqual(['pages', 'files', 'content']);
    expect(result.degraded.images).toBe(2);
    expect(result.plain).toBe(0);
    const read = (page: string) => {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, seeded.get(page)!);
      return yXmlFragmentToProsemirrorJSON(ydoc.getXmlFragment('default')) as JSONContent;
    };
    // pg0 root, pg1 folder W, pg2 A, pg3 B.
    const b = read('pg3');
    expect(types(b)).toEqual(['image', 'paragraph']);
    expect(b.content![0].attrs).toMatchObject({ file: 'st:0.png', alt: 'first' });
    expect(b.content![1].content).toEqual([{ type: 'text', text: '[Image: bad]' }]);
  });

  it('stay behind as placeholders when no upload URLs come', async () => {
    const plan = readExport(
      'w.zip',
      zipSync({ 'W/A.md': strToU8('![x](uploads/a.png)'), 'W/uploads/a.png': new Uint8Array([1]) }),
    );
    let n = 0;
    const result = await runImport(plan, 'Imported', pageSchema(), {
      createPages: async (items) => items.map(() => `pg${n++}`),
      seed: async () => {},
      remove: async () => {},
      url: (id) => id,
      uploadUrls: async () => {
        throw new Error('You can’t edit this space');
      },
      upload: async () => 'never',
    });
    expect(result.filesFailed).toEqual([{ name: 'a.png', error: 'You can’t edit this space' }]);
    expect(result.degraded.images).toBe(1);
    expect(result.failed).toEqual([]);
  });

  it('fit inside lists, checklists, quotes and toggles, from both formats', () => {
    const c = ctx({}, { [IMG]: png, 'uploads/a.png': png });
    const item = (type: string, extra = {}) => ({ type, ...extra, content: [p(t('see'), img(IMG, 'x'))] });
    const json = fromOutline(
      {
        type: 'doc',
        content: [
          { type: 'bullet_list', content: [item('list_item')] },
          { type: 'checkbox_list', content: [item('checkbox_item', { attrs: { checked: true } })] },
          { type: 'blockquote', content: [p(img(IMG))] },
          { type: 'container_toggle', content: [p(t('More')), p(img(IMG))] },
        ],
      },
      c,
    );
    expect(json.content!.map((b) => JSON.stringify(b).match(/"type":"image"/g)?.length)).toEqual([
      1, 1, 1, 1,
    ]);
    expect(json.content![1].content![0].content!.map((n) => n.type)).toEqual(['paragraph', 'image']);
    expect(encode(pageSchema(), json).plain).toBe(false);
    const md = fromMarkdown(
      [
        '- see ![x](uploads/a.png)',
        '',
        'Then:',
        '',
        '- [x] done ![x](uploads/a.png)',
        '',
        '> ![x](uploads/a.png)',
        '',
        '+++ More',
        '![x](uploads/a.png)',
        '+++',
      ].join('\n'),
      'T',
      c,
    );
    expect(types(md)).toEqual(['bulletList', 'paragraph', 'taskList', 'blockquote', 'details']);
    expect(JSON.stringify(md).match(/"type":"image"/g)?.length).toBe(4);
    expect(encode(pageSchema(), md).plain).toBe(false);
    expect(c.degraded.images).toBe(0);
  });

  it('aren’t uploaded when they can only be placeholders', async () => {
    const plan = readExport(
      'w.zip',
      zipSync({
        'W/A.md': strToU8('## ![x](uploads/a.png)\n\n## Title ![y](uploads/b.png)'),
        'W/uploads/a.png': new Uint8Array([1]),
        'W/uploads/b.png': new Uint8Array([2]),
      }),
    );
    expect(plan.assets.size).toBe(0);
    expect(plan.unused).toBe(2);
    expect(plan.degraded.images).toBe(2);
    let n = 0;
    const result = await runImport(plan, 'Imported', pageSchema(), {
      createPages: async (items) => items.map(() => `pg${n++}`),
      seed: async () => {},
      remove: async () => {},
      url: (id) => id,
      uploadUrls: async () => {
        throw new Error('no upload URLs expected');
      },
      upload: async () => {
        throw new Error('no uploads expected');
      },
    });
    expect(result).toMatchObject({ files: 0, filesFailed: [], failed: [] });
    expect(result.degraded.images).toBe(2);
  });
});

it('retains rich marks, formulas, diagram source and supported embeds without external requests', () => {
  const c = ctx();
  const result = fromOutline(
    {
      type: 'doc',
      content: [
        p(
          t('Important', [
            { type: 'highlight', attrs: { color: '#ffe28a' } },
            { type: 'color', attrs: { color: '#1974be' } },
          ]),
          { type: 'math_inline', content: [t('E=mc^2')] },
        ),
        { type: 'embed', attrs: { href: 'https://youtu.be/abcdefghijk' } },
        { type: 'embed', attrs: { href: 'https://www.youtube.com.example.org/watch?v=abcdefghijk' } },
        { type: 'code_fence', attrs: { language: 'mermaid' }, content: [t('graph TD; A-->B')] },
        p(t('Review', [{ type: 'comment', attrs: { id: 'old' } }])),
      ],
    },
    c,
  );
  expect(types(result)).toEqual(['paragraph', 'externalEmbed', 'paragraph', 'codeBlock', 'paragraph']);
  expect(result.content![0].content![0].marks?.map((m) => m.type)).toEqual(['highlight', 'textStyle']);
  expect(result.content![0].content![1]).toMatchObject({ type: 'formula', attrs: { source: 'E=mc^2' } });
  expect(c.degraded).toMatchObject({ embeds: 1, comments: 1 });
  expect(encode(pageSchema(), result).plain).toBe(false);
});
