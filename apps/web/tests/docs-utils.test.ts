import { describe, expect, it } from 'vitest';
import { csv, embedUrl } from '../src/lib/work/rich-utils';
import { pack, unpack } from '../src/lib/work/doc-tools';
import { pageSchema } from '../src/lib/work/editor.svelte';
import type { Editor } from '@tiptap/core';

describe('document exchange', () => {
  it('only constructs frames for approved hosts and paths', () => {
    for (const input of [
      'http://youtu.be/abcdefghijk',
      'https://docs.google.com.invalid/document/d/a',
      'https://www.figma.com@evil.example/file/a',
      'https://docs.google.com:444/document/d/x',
      'javascript:alert(1)',
    ])
      expect(embedUrl(input)).toBeNull();
    expect(embedUrl('https://youtu.be/abcdefghijk?t=1')).toBe(
      'https://www.youtube-nocookie.com/embed/abcdefghijk',
    );
    expect(embedUrl('https://docs.google.com/spreadsheets/d/a1_b/edit')).toBe(
      'https://docs.google.com/spreadsheets/d/a1_b/preview',
    );
    expect(embedUrl('https://www.figma.com/design/id/name')).toMatch(/^https:\/\/www.figma.com\/embed\?/);
  });
  it('escapes CSV delimiters, line breaks and spreadsheet formulas', () => {
    expect(
      csv([
        ['one,two', '"quoted"'],
        ['line\nbreak', ' =cmd()'],
      ]),
    ).toBe('"one,two","""quoted"""\r\n"line\nbreak","\' =cmd()"');
  });
  it('bounds untrusted revision data and validates it against the editor schema', () => {
    const editor = { schema: pageSchema() } as Editor;
    const json = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '回復 🧩' }] }],
    };
    expect(unpack(pack(json), editor).toJSON()).toEqual(json);
    expect(() => unpack('9999999999:AAAA', editor)).toThrow('Invalid revision size');
    expect(() => unpack(pack({ type: 'doc', content: [{ type: 'notANode' }] }), editor)).toThrow();
  });
});
