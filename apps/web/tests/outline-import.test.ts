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
import { ImportError, readExport, type ImportNode } from '../src/lib/work/outline/reader';
import { TreeFailed, encode, runImport, type NewPageItem } from '../src/lib/work/outline/run';
import { pageSchema } from '../src/lib/work/editor.svelte';

const ctx = (pages: Record<string, string> = {}): ConvertContext => ({
  page: (ref) => pages[ref],
  url: (id) => `/s/sp/p/${id}`,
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
      'paragraph',
      'paragraph',
      'horizontalRule',
      'paragraph',
    ]);
    const [, intro, tasks, ordered, callout, details, code, mentions, image, header] = json.content!;
    expect(intro.content![1]).toMatchObject({ text: 'boards', marks: [{ type: 'bold' }] });
    // A link to another imported document becomes its page's chip.
    expect(intro.content![3]).toEqual({ type: 'pageRef', attrs: { id: 'page-spec', label: '' } });
    expect(tasks.content!.map((i) => i.attrs!.checked)).toEqual([true, false]);
    expect(ordered.attrs).toEqual({ start: 3 });
    expect(callout.attrs!.emoji).toBe('⚠️');
    expect(types(callout)).toEqual(['paragraph', 'paragraph']);
    expect(details.content![0]).toMatchObject({ type: 'detailsSummary', content: [{ text: 'More' }] });
    expect(code).toMatchObject({ attrs: { language: 'rust' }, content: [{ text: 'fn main() {}' }] });
    // People become text; a document mention becomes a page chip.
    expect(mentions.content).toEqual([
      { type: 'text', text: '@Ann' },
      { type: 'text', text: ' and ' },
      { type: 'pageRef', attrs: { id: 'page-spec', label: '' } },
    ]);
    expect(image.content).toEqual([{ type: 'text', text: '[Image: Diagram]' }]);
    expect(header.content!.map((n) => n.text).join('')).toBe('Name | Owner');
    expect(c.degraded).toMatchObject({ images: 1, tables: 1, mentions: 1, unknown: 1 });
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
      { type: 'text', text: ' and @' },
      { type: 'text', text: 'Ann' },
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
    expect(plan.files).toBe(1);
    expect(titles(plan.roots)).toEqual([
      ['Engineering', [['Architecture', ['Storage', 'Draft']], 'Onboarding']],
    ]);
    const [eng] = plan.roots;
    expect(eng.icon).toBeUndefined(); // Outline's own icon names don't carry over
    expect(eng.children[1].icon).toBe('🎉');
    const body = eng.children[0].body!(
      (key) => ({ d1: 'page-1' })[key],
      (id) => `/s/sp/p/${id}`,
      noneDegraded(),
    );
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
      (key) => (key === 'Handbook/Benefits/Leave' ? 'page-leave' : undefined),
      (id) => `/p/${id}`,
      noneDegraded(),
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
    expect(types(json)).toEqual([
      'heading',
      'bulletList',
      'taskList',
      'paragraph',
      'paragraph',
      'paragraph',
      'codeBlock',
    ]);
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
    expect(json.content![6].content).toEqual([{ type: 'text', text: '!!not a placeholder!!' }]);
    expect(c.degraded).toMatchObject({ links: 1, tables: 1 });
    expect(encode(pageSchema(), json).plain).toBe(false);
  });
});
