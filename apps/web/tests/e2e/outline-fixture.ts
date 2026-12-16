// A small Outline JSON export, built the way Outline writes one: metadata.json plus one file per collection, and
// each attachment at its storage key.
import { strToU8, zipSync } from 'fflate';

/** A 2×1 PNG, small enough to inline and real enough for a browser to decode. */
export const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=',
  'base64',
);

const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });

export function outlineExport(): Buffer {
  const collection = {
    collection: {
      id: 'col-1',
      name: 'Engineering',
      icon: '🛠️',
      documentStructure: [
        { id: 'doc-arch', children: [{ id: 'doc-storage', children: [] }] },
        { id: 'doc-onboard', children: [] },
      ],
    },
    documents: {
      'doc-arch': {
        id: 'doc-arch',
        urlId: 'Arch01',
        title: 'Architecture',
        data: {
          type: 'doc',
          content: [
            { type: 'heading', attrs: { level: 2 }, content: [t('Overview')] },
            p(
              t('Start with '),
              t('onboarding', [{ type: 'link', attrs: { href: '/doc/onboarding-Onb01' } }]),
            ),
            {
              type: 'checkbox_list',
              content: [
                { type: 'checkbox_item', attrs: { checked: true }, content: [p(t('Pick a database'))] },
                {
                  type: 'checkbox_item',
                  attrs: { checked: false },
                  content: [p(t('Write the quokka spec'))],
                },
              ],
            },
            { type: 'container_notice', attrs: { style: 'warning' }, content: [p(t('Mind the migrations'))] },
          ],
        },
      },
      'doc-storage': {
        id: 'doc-storage',
        urlId: 'Sto01',
        title: 'Storage',
        parentDocumentId: 'doc-arch',
        data: {
          type: 'doc',
          content: [
            p(t('Blobs live in object storage.')),
            p({
              type: 'image',
              attrs: { src: '/api/attachments.redirect?id=att-png', alt: 'Bucket layout' },
            }),
            {
              type: 'attachment',
              attrs: { href: '/api/attachments.redirect?id=att-txt', title: 'limits.txt', size: 6 },
            },
          ],
        },
      },
      'doc-onboard': {
        id: 'doc-onboard',
        urlId: 'Onb01',
        title: 'Onboarding',
        icon: '🎉',
        data: { type: 'doc', content: [p(t('Welcome aboard.'))] },
      },
    },
    attachments: {
      'att-png': {
        id: 'att-png',
        documentId: 'doc-storage',
        key: 'uploads/u1/a1/layout.png',
        name: 'layout.png',
        contentType: 'image/png',
        size: tinyPng.length,
      },
      'att-txt': {
        id: 'att-txt',
        documentId: 'doc-storage',
        key: 'uploads/u1/a2/limits.txt',
        name: 'limits.txt',
        contentType: 'text/plain',
        size: 6,
      },
    },
  };
  return Buffer.from(
    zipSync({
      'metadata.json': strToU8(JSON.stringify({ exportVersion: 1, version: '0.80.0' })),
      'Engineering.json': strToU8(JSON.stringify(collection)),
      'uploads/u1/a1/layout.png': new Uint8Array(tinyPng),
      'uploads/u1/a2/limits.txt': strToU8('max 5\n'),
    }),
  );
}
