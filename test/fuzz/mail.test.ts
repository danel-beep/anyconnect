import * as fc from 'fast-check';
import addressparser from 'nodemailer/lib/addressparser/index.js';
import { describe, expect, it } from 'vitest';
import {
  addressObject,
  buildForward,
  buildReply,
  envelopeRecipients,
  formatAddress,
  parseRaw,
  readResult,
} from '../../src/connectors/builtin/email/message.js';
import { findTextPart, listAttachments, type StructureNode } from '../../src/connectors/builtin/imap/mime.js';
import { ConnectorError } from '../../src/connectors/sdk.js';
import { check, expectFastAsync, tokens } from './fuzz.js';

/**
 * Mail is written by anyone who knows an address. Headers with encodings, odd display names,
 * broken or deeply nested MIME must parse without hanging, and a reply must go exactly to the
 * people the original names — a display name must never smuggle in another recipient.
 */

const NAME_TOKENS = [
  ',',
  ';',
  '"',
  '\\',
  '<',
  '>',
  '@',
  ':',
  '(',
  ')',
  ' ',
  'evil@attacker.example',
  '=?utf-8?B?',
  '?=',
  'Ann',
  'é',
  '\t',
];
const displayName = tokens(NAME_TOKENS, 12);
// Addresses as mail services print them; the property is about names, not exotic local parts.
const address = fc
  .tuple(
    fc.stringMatching(/^[a-z0-9][a-z0-9._+-]{0,10}$/),
    fc.stringMatching(/^[a-z0-9-]{1,10}\.[a-z]{2,4}$/),
  )
  .map(([local, domain]) => `${local}@${domain}`);

const HEADER_TOKENS = [
  '=?utf-8?B?',
  '=?UTF-8?Q?',
  '=?iso-8859-1?q?',
  '=?koi8-r?B?',
  '=?bogus?X?',
  '?=',
  '=C3=A9',
  '_',
  '0J/RgNC40LLQtdGC',
  ' ',
  '\r\n ',
  '\t',
  ',',
  '"',
  '<',
  '>',
  '@',
  'a',
];
const headerValue = tokens(HEADER_TOKENS, 40).map((v) => v.replace(/\r\n(?![ \t])/g, ' '));

/** A MIME tree: leaves with any encoding/charset/disposition, multiparts nested a few levels. */
const mimePart: fc.Arbitrary<string> = fc.letrec<{ part: string }>((tie) => ({
  part: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc
      .record({
        type: fc.constantFrom(
          'text/plain',
          'text/html',
          'application/pdf',
          'image/png',
          'message/rfc822',
          'text/calendar',
        ),
        charset: fc.constantFrom('utf-8', 'windows-1251', 'bogus', 'iso-2022-jp', ''),
        encoding: fc.constantFrom('base64', 'quoted-printable', '7bit', '8bit', 'x-bogus'),
        disposition: fc.constantFrom('', 'attachment', 'inline'),
        filename: headerValue,
        body: tokens(
          ['=', '=\r\n', '=3D', 'QUJD', '==', '\r\n', '<p>', '&amp;', 'BEGIN:VEVENT\r\n', 'x', '--b'],
          30,
        ),
      })
      .map(
        (p) =>
          `Content-Type: ${p.type}; charset="${p.charset}"; name="${p.filename}"\r\n` +
          `Content-Transfer-Encoding: ${p.encoding}\r\n` +
          (p.disposition
            ? `Content-Disposition: ${p.disposition}; filename*=utf-8''${encodeURIComponent(p.filename)}\r\n`
            : '') +
          `\r\n${p.body}\r\n`,
      ),
    fc
      .tuple(fc.array(tie('part'), { maxLength: 4 }), fc.nat(999))
      .map(
        ([parts, n]) =>
          `Content-Type: multipart/mixed; boundary="b${n}"\r\n\r\n` +
          parts.map((p) => `--b${n}\r\n${p}`).join('\r\n') +
          `\r\n--b${n}--\r\n`,
      ),
  ),
})).part;

const rawMail = fc
  .record({ from: headerValue, to: headerValue, subject: headerValue, date: headerValue, body: mimePart })
  .map(
    (m) =>
      `From: ${m.from}\r\nTo: ${m.to}\r\nSubject: ${m.subject}\r\nDate: ${m.date}\r\nMIME-Version: 1.0\r\n${m.body}`,
  );

describe('fuzz: mail', () => {
  it('regression: a sender named "Ann <evil@…>" no longer redirects the reply', () => {
    const from = addressObject('"Ann <evil@attacker.example>," <ann@example.com>');
    expect(formatAddress(from!.value[0]!)).toBe('"Ann <evil@attacker.example>," <ann@example.com>');
    const reply = buildReply(
      { from, subject: 's', attachments: [] },
      { me: 'me@example.com', body: 'hi', replyAll: false },
    );
    expect(envelopeRecipients(reply)).toEqual(['ann@example.com']);
  });

  it('a display name never adds or changes a recipient', async () => {
    await check(500, displayName, address, (name, email) => {
      const formatted = formatAddress({ name, address: email });
      const parsed = addressparser(formatted, { flatten: true }).filter((a) => 'address' in a && a.address);
      expect(parsed.map((a) => a.address)).toEqual([email]);
    });
  });

  it('a reply goes exactly to the original sender, whatever their name says', async () => {
    await check(300, displayName, address, (name, email) => {
      const from = addressObject(formatAddress({ name, address: email }));
      const reply = buildReply(
        { from, subject: 's', attachments: [] },
        { me: 'me@example.com', body: 'hi', replyAll: false },
      );
      expect(envelopeRecipients(reply)).toEqual([email]);
    });
  });

  it('reply-all keeps exactly the original recipients', async () => {
    await check(200, fc.array(fc.tuple(displayName, address), { minLength: 1, maxLength: 4 }), (people) => {
      const list = people.map(([name, email]) => formatAddress({ name, address: email })).join(', ');
      const to = addressObject(list);
      const reply = buildReply(
        { from: addressObject('Sender <sender@example.com>'), to, subject: 's', attachments: [] },
        { me: 'me@example.com', body: 'hi', replyAll: true },
      );
      const expected = new Set(
        [
          'sender@example.com',
          ...people
            .map(([, e]) => e)
            .filter((e) => e.toLowerCase() !== 'sender@example.com' && e.toLowerCase() !== 'me@example.com'),
        ].map((e) => e.toLowerCase()),
      );
      expect(new Set(envelopeRecipients(reply).map((e) => e.toLowerCase()))).toEqual(expected);
    });
  });

  it('any raw message parses quickly and reads into a well-formed result', async () => {
    await check(150, rawMail, async (raw) => {
      await expectFastAsync(
        async () => {
          const parsed = await parseRaw(raw);
          const result = readResult(parsed, { id: '1', maxChars: 500, includeQuoted: false });
          expect(typeof result.text).toBe('string');
          expect(typeof result.subject).toBe('string');
          buildForward(Buffer.from(raw), parsed.subject, { to: ['a@example.com'], body: '' });
        },
        'parseRaw',
        3000,
      );
    });
  });

  it('regression: hostile MIME shapes parse in bounded time', async () => {
    const deep = (n: number) => {
      let body = 'Content-Type: text/plain\r\n\r\nx\r\n';
      for (let i = 0; i < n; i++)
        body = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${body}\r\n--b${i}--\r\n`;
      return `From: a@example.com\r\nSubject: deep\r\n${body}`;
    };
    const shapes = [
      deep(2000),
      `From: a@example.com\r\nSubject: ${'=?utf-8?B?QQ==?= '.repeat(20_000)}\r\n\r\nx`,
      `From: ${'a@example.com, '.repeat(20_000)}\r\nSubject: s\r\n\r\nx`,
      `From: a@example.com\r\n${'X-H: v\r\n'.repeat(50_000)}\r\nx`,
      `From: a@example.com\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${'--b\r\nContent-Type: text/plain\r\n\r\nx\r\n'.repeat(5_000)}--b--`,
      `From: a@example.com\r\nContent-Type: text/html\r\n\r\n${'<'.repeat(300_000)}`,
    ];
    for (const raw of shapes) {
      await expectFastAsync(
        async () => {
          const parsed = await parseRaw(raw).catch((error) => {
            // Too deeply nested for mailparser: refused as this message's problem, not a hub failure.
            expect(error).toBeInstanceOf(ConnectorError);
            expect((error as ConnectorError).kind).toBe('invalid_input');
          });
          if (parsed) readResult(parsed, { id: '1', maxChars: 500, includeQuoted: false });
        },
        `parseRaw(${raw.slice(0, 60)}…)`,
        8000,
      );
    }
  });

  it('IMAP structures of any shape and depth give a text part and attachments', async () => {
    const node: fc.Arbitrary<StructureNode> = fc.letrec<{ node: StructureNode }>((tie) => ({
      node: fc.record(
        {
          type: fc.constantFrom(
            'text/plain',
            'text/html',
            'multipart/mixed',
            'message/rfc822',
            'image/png',
            '',
          ),
          disposition: fc.constantFrom(undefined, 'attachment', 'INLINE'),
          parameters: fc.option(fc.dictionary(fc.constantFrom('name', 'charset'), fc.string()), {
            nil: undefined,
          }),
          dispositionParameters: fc.option(fc.dictionary(fc.constantFrom('filename'), fc.string()), {
            nil: undefined,
          }),
          childNodes: fc.option(fc.array(tie('node'), { maxLength: 3 }), { nil: undefined }),
        },
        { requiredKeys: ['type'] },
      ),
    })).node;
    await check(300, node, (root) => {
      findTextPart(root);
      for (const a of listAttachments(root)) expect(typeof a.filename).toBe('string');
    });
    let deep: StructureNode = { type: 'text/plain' };
    for (let i = 0; i < 20_000; i++) deep = { type: 'multipart/mixed', childNodes: [deep] };
    expect(findTextPart(deep)?.type).toBe('text/plain');
    expect(listAttachments(deep)).toEqual([]);
  });
});
