import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cleanTag, parseBrowser } from '../../src/analytics/classify.js';
import { decodePart } from '../../src/connectors/builtin/imap/mime.js';
import { readableText } from '../../src/connectors/builtin/slack.js';
import { nextLink } from '../../src/connectors/manifest/compile.js';
import { invitationTextRisk } from '../../src/connectors/risk.js';
import { scrubSecrets } from '../../src/ops/scrub.js';
import { check, expectFast, HUGE, repeatTo, tokens } from './fuzz.js';

/**
 * Regexes that backtracked on long input (found by a static ReDoS scan of every regex literal in
 * `src/`, see docs/TESTING.md «Фаззинг»), each through the function that runs it on outside text:
 * message text from Slack, Link headers of services, user agents and campaign tags of visitors,
 * error text, AI-written event descriptions, broken mail bodies. Each must stay linear and keep
 * its meaning.
 */

describe('fuzz: patterns on outside text stay linear', () => {
  it('Slack message markup', async () => {
    await check(30, tokens(['<', '>', '<@U0', '|', '<#C1|', '<http:', '<https://a', 'x'], 6), (unit) => {
      expectFast(() => readableText(repeatTo(unit), new Map()), `readableText(${JSON.stringify(unit)}×)`);
    });
    expect(
      readableText(
        'hi <@U1|ann> in <#C2|general>: <https://a.example|site> <https://b.example>',
        new Map([['U1', 'Ann']]),
      ),
    ).toBe('hi @Ann in #general: site (https://a.example) https://b.example');
  });

  it('Link headers of a service', async () => {
    await check(30, tokens(['<', '>', ';', ',', 'rel=', '"', 'next', ' ', 'EL=', 'x'], 6), (unit) => {
      expectFast(() => nextLink(repeatTo(unit, 100_000)), `nextLink(${JSON.stringify(unit)}×)`);
    });
    expect(nextLink('<https://a/p2>; rel="next", <https://a/p9>; rel="last"')).toBe('https://a/p2');
    expect(nextLink('<https://a/p1>; rel="prev", <https://a/p3>; rel="next"; results="true"')).toBe(
      'https://a/p3',
    );
    expect(nextLink('<https://a/p3>; rel="next"; results="false"')).toBeUndefined();
    expect(nextLink('<https://a/p3>; rel="nextish"')).toBeUndefined();
    expect(nextLink('<https://a/p3>; rel=next')).toBe('https://a/p3');
  });

  it('visitor user agents and campaign tags', async () => {
    await check(30, tokens(['Android', 'Mobile', 'ANDROID', 'Mobi', '_', '/', ' ', 'x'], 6), (unit) => {
      expectFast(() => parseBrowser(repeatTo(unit, 16_000)), 'parseBrowser');
      expectFast(() => cleanTag(repeatTo(unit, 16_000, 'a', 'b')), 'cleanTag');
    });
    expect(parseBrowser('Mozilla/5.0 (Linux; Android 14) Mobile Safari').device).toBe('mobile');
    expect(cleanTag('__Spring Sale!__')).toBe('spring_sale');
  });

  it('error text with secrets', async () => {
    await check(30, tokens(['token', 'secret', 'A', '=', ':', '@', '%', '-', '_', 'http://'], 6), (unit) => {
      expectFast(() => scrubSecrets(repeatTo(unit), 2000), 'scrubSecrets');
    });
    expect(scrubSecrets(`${'x'.repeat(5000)} api_key=abcdef123`, 100)).not.toContain('abcdef123');
    expect(scrubSecrets('failed: password=hunter2 for user', 100)).toBe(
      'failed: password=[redacted] for user',
    );
  });

  it('event text that may name a guest', async () => {
    await check(30, tokens(['a', '@', '.', ' ', '<', '>', 'b.c'], 6), (unit) => {
      expectFast(() => invitationTextRisk(repeatTo(unit)), 'invitationTextRisk');
    });
    // Same verdicts as the old regex `[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+`.
    const OLD = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/;
    await check(1000, tokens(['a', '@', '.', ' ', '<', '>', '\n', 'b', '@@', '..'], 12), (text) => {
      expect(Boolean(invitationTextRisk(text))).toBe(OLD.test(text));
    });
  });

  it('a broken mail body full of undecodable bytes', () => {
    const raw = Buffer.concat([Buffer.alloc(HUGE, 0xff), Buffer.from('end'), Buffer.from([0xe2, 0x82])]);
    let text = '';
    expectFast(() => {
      text = decodePart(raw, '8bit', 'utf-8');
    }, 'decodePart');
    expect(text.endsWith('end')).toBe(true);
  });

  it('decodePart drops only the cut character at the end', async () => {
    await check(300, fc.string({ unit: 'grapheme', maxLength: 40 }), fc.nat(3), (text, cut) => {
      const bytes = Buffer.from(text, 'utf8');
      const decoded = decodePart(bytes.subarray(0, Math.max(0, bytes.length - cut)), undefined, 'utf-8');
      expect(text.startsWith(decoded)).toBe(true);
    });
  });
});
