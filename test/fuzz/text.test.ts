import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stripQuotedTail } from '../../src/connectors/builtin/email/message.js';
import { decodePart, htmlToPreviewText, toSnippet } from '../../src/connectors/builtin/imap/mime.js';
import {
  cleanLine,
  htmlToText,
  snippetText,
  stripInvisible,
  truncateText,
} from '../../src/connectors/shape.js';
import { check, expectFast, repeatTo, tokens } from './fuzz.js';

/**
 * Text that arrives from outside — mail bodies, HTML, previews — goes through these helpers on
 * every read, and `stripInvisible` runs on every string of every tool result. Each must finish in
 * linear time on hostile input (a regex that backtracks over a 1 MB body stalls the whole hub) and
 * keep its promises on any input.
 */

const HTML_TOKENS = [
  '<',
  '>',
  '</',
  '/>',
  '<a ',
  '<a href="',
  'href=',
  '"',
  "'",
  '</a>',
  '<!--',
  '-->',
  '<script',
  '</script>',
  '<style>',
  '</style',
  '<head',
  '<svg',
  '<br',
  '<p>',
  '<li>',
  '</li >',
  '<title',
  '&',
  '&#',
  '&#x',
  ';',
  '&amp;',
  '&nbsp;',
  ' ',
  '\t',
  '\n',
  '\r\n',
  '=',
  'x',
];

const BLANKS = [
  ' ',
  '\t',
  '\n',
  '\r',
  '\u00a0',
  '\u200b',
  '\u200c',
  '\u200d',
  '\ufeff',
  '\u2007',
  '\u3000',
  'x',
  '\u00ad',
];

const MAIL_TOKENS = ['>', '> ', '\n', '\r\n', ' ', 'wrote:', 'On Mon', 'x', '\t', '>>'];

describe('fuzz: text from outside', () => {
  it('htmlToText stays linear and never throws', async () => {
    await check(60, tokens(HTML_TOKENS, 8), (unit) => {
      expectFast(() => htmlToText(repeatTo(unit)), `htmlToText(${JSON.stringify(unit)}×)`);
    });
  });

  it('htmlToText leaves no tag behind, not even one split by another', async () => {
    expect(htmlToText('<scr<b>ipt>alert(1)</scr</b>ipt> <a href="x"><scr<i>ipt></a>')).not.toContain('<');
    expect(htmlToText('1 &lt; 2')).toBe('1 < 2');
    await check(500, tokens(HTML_TOKENS.filter((t) => !t.includes('&'))), (html) => {
      expect(htmlToText(html.replace(/&/g, ''))).not.toContain('<');
    });
  });

  it('htmlToText respects maxLength on any HTML', async () => {
    await check(300, tokens(HTML_TOKENS), fc.integer({ min: 1, max: 200 }), (html, max) => {
      const text = htmlToText(html, { maxLength: max });
      expect(text.length).toBeLessThanOrEqual(max + ` … [+${html.length} chars]`.length);
    });
  });

  it('htmlToPreviewText stays linear', async () => {
    await check(60, tokens(HTML_TOKENS, 8), (unit) => {
      expectFast(() => htmlToPreviewText(repeatTo(unit)), `htmlToPreviewText(${JSON.stringify(unit)}×)`);
    });
  });

  it('stripInvisible stays linear on runs of blanks', async () => {
    await check(60, tokens(BLANKS, 6), (unit) => {
      expectFast(() => stripInvisible(repeatTo(unit)), `stripInvisible(${JSON.stringify(unit)}×)`);
    });
  });

  it('stripInvisible leaves no invisible padding and keeps visible text', async () => {
    await check(500, tokens(BLANKS, 30), (text) => {
      const out = stripInvisible(text);
      expect(out).not.toMatch(/[\u00ad\u200b\ufeff\u00a0\u2007\u3000]/);
      // Whitespace and every character that renders as nothing (format controls, fillers).
      const visible = (s: string) =>
        s.replace(/\s|\p{Cf}|\u034f|\u115f|\u1160|\u17b4|\u17b5|[\u180b-\u180f]|\u3164|\uffa0/gu, '');
      expect(visible(out)).toBe(visible(text));
    });
  });

  it('cleanLine, snippetText and toSnippet give one bounded line, fast', async () => {
    await check(
      300,
      tokens([...BLANKS, ...MAIL_TOKENS], 40),
      fc.integer({ min: 2, max: 300 }),
      (text, max) => {
        expect(cleanLine(text)).not.toMatch(/\n/);
        expect(snippetText(text, max).length).toBeLessThanOrEqual(max);
        expect(toSnippet(text, max).length).toBeLessThanOrEqual(max);
      },
    );
    await check(30, tokens([...BLANKS, ...MAIL_TOKENS], 6), (unit) => {
      expectFast(() => toSnippet(repeatTo(unit)), `toSnippet(${JSON.stringify(unit)}×)`);
    });
  });

  it('truncateText keeps the start and says how much it cut', async () => {
    await check(300, fc.string({ maxLength: 400 }), fc.integer({ min: 1, max: 300 }), (text, max) => {
      const out = truncateText(text, max);
      if (text.length <= max) {
        expect(out).toBe(text);
        return;
      }
      const kept = out.slice(0, out.lastIndexOf('… [+'));
      expect(text.startsWith(kept)).toBe(true);
      expect(out.endsWith(` chars]`)).toBe(true);
    });
  });

  it('stripQuotedTail stays linear and returns the start of the text', async () => {
    await check(300, tokens(MAIL_TOKENS, 40), (text) => {
      const { text: out, removed } = stripQuotedTail(text);
      if (removed) expect(text.replace(/\r\n/g, '\n').startsWith(out)).toBe(true);
      else expect(out).toBe(text);
    });
    await check(30, tokens(MAIL_TOKENS, 6), (unit) => {
      expectFast(() => stripQuotedTail(repeatTo(unit)), `stripQuotedTail(${JSON.stringify(unit)}×)`);
    });
  });

  it('decodePart decodes any (cut) bytes in any declared encoding and charset', async () => {
    const encoding = fc.constantFrom(
      undefined,
      'base64',
      'BASE64',
      'quoted-printable',
      '7bit',
      '8bit',
      'x-uue',
      '',
    );
    const charset = fc.constantFrom(
      undefined,
      '',
      'utf-8',
      'windows-1251',
      'koi8-r',
      'iso-2022-jp',
      'utf-16le',
      'bogus',
      'gb18030',
    );
    const bytes = fc.oneof(
      fc.uint8Array({ maxLength: 300 }),
      tokens(['=', '=\r\n', '=3D', '=C3=A9', '=E', 'QUJD', '==', '\r\n', 'x'], 60).map((s) =>
        Buffer.from(s, 'latin1'),
      ),
    );
    await check(500, bytes, encoding, charset, (raw, enc, cs) => {
      expect(typeof decodePart(Buffer.from(raw), enc, cs)).toBe('string');
    });
    await check(20, tokens(['=', '=\r\n', '=3D', 'A', '\r\n'], 6), encoding, (unit, enc) => {
      expectFast(() => decodePart(Buffer.from(repeatTo(unit), 'latin1'), enc, 'utf-8'), 'decodePart');
    });
  });
});
