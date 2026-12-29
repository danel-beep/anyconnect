import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  botUpdateToMessages,
  parseChatId,
  telegramFileRoute,
} from '../../src/connectors/builtin/telegram-bot.js';
import {
  cloudWebhookToMessages,
  cloudWebhookToStatuses,
  renderTemplate,
  templateVariables,
} from '../../src/connectors/builtin/whatsapp.js';
import type { InboundMessage } from '../../src/connectors/messaging.js';
import { fileKindOf, fileKindOfMime } from '../../src/connectors/messaging-actions.js';
import { fileNameFromUrl } from '../../src/connectors/messaging-http.js';
import { check, expectFast, hostileJson, repeatTo, tokens } from './fuzz.js';

/**
 * Messenger webhooks (Telegram Bot API, WhatsApp Cloud API) are signed, but their shape is the
 * service's: a field Telegram adds or leaves out must not throw, because a webhook that answers 500
 * is retried by the messenger again and again. Messages that come out must be well formed (the
 * store writes them as they are).
 */

/** Any JSON, sometimes dressed in the shape the parser looks for, so it gets past the first checks. */
function shaped<T>(shape: (value: unknown) => T): fc.Arbitrary<unknown> {
  return fc.oneof(hostileJson, hostileJson.map(shape));
}

const tgMessage = fc.record(
  {
    message_id: hostileJson,
    date: fc.oneof(fc.integer(), hostileJson),
    edit_date: hostileJson,
    chat: fc.oneof(
      hostileJson,
      fc.record({ id: hostileJson, type: hostileJson, title: hostileJson }, { requiredKeys: [] }),
    ),
    from: hostileJson,
    sender_chat: hostileJson,
    text: hostileJson,
    caption: hostileJson,
    photo: hostileJson,
    document: hostileJson,
    sticker: hostileJson,
    location: hostileJson,
    contact: hostileJson,
    reply_to_message: hostileJson,
    business_connection_id: hostileJson,
  },
  { requiredKeys: [] },
);
const tgUpdate = fc.oneof(
  hostileJson,
  fc.record({ message: tgMessage }),
  fc.record({ edited_business_message: tgMessage }),
  fc.record({
    deleted_business_messages: fc.record(
      { chat: hostileJson, message_ids: hostileJson, business_connection_id: hostileJson },
      { requiredKeys: [] },
    ),
  }),
);

const waPayload = shaped((value) => ({
  entry: [
    {
      changes: [
        {
          field: 'messages',
          value: { messages: [value], statuses: [value], contacts: [value], metadata: value },
        },
      ],
    },
  ],
}));

function wellFormed(message: InboundMessage): void {
  expect(typeof message.externalId).toBe('string');
  expect(typeof message.chat.externalId).toBe('string');
  expect(message.externalId.length).toBeGreaterThan(0);
  expect(Number.isNaN(message.sentAt.getTime())).toBe(false);
  if (message.editedAt) expect(Number.isNaN(message.editedAt.getTime())).toBe(false);
  if (message.text !== undefined) expect(typeof message.text).toBe('string');
  for (const a of message.attachments ?? []) {
    expect(typeof a.externalId).toBe('string');
    if (a.name !== undefined) expect(typeof a.name).toBe('string');
    if (a.mimeType !== undefined) expect(typeof a.mimeType).toBe('string');
  }
}

describe('fuzz: messenger webhooks', () => {
  it('Telegram updates of any shape give well-formed messages or none', async () => {
    await check(600, tgUpdate, fc.boolean(), (update, plain) => {
      for (const message of botUpdateToMessages(update as never, '42', { plainChats: plain }))
        wellFormed(message);
    });
  });

  it('WhatsApp payloads of any shape give well-formed messages and statuses or none', async () => {
    await check(600, waPayload, fc.option(fc.string({ maxLength: 4 })), (payload, own) => {
      for (const message of cloudWebhookToMessages(payload as never, own ?? undefined)) wellFormed(message);
      for (const status of cloudWebhookToStatuses(payload as never, own ?? undefined)) {
        expect(typeof status.chatExternalId).toBe('string');
        expect(typeof status.messageExternalId).toBe('string');
      }
    });
  });

  it('chat ids split back the way they were built', async () => {
    await check(300, fc.string(), (id) => {
      const { chatId, businessConnectionId } = parseChatId(id);
      expect(businessConnectionId === undefined ? chatId : `${chatId}@${businessConnectionId}`).toBe(id);
    });
  });

  it('template variables and rendering stay linear and never throw', async () => {
    const text = tokens(['{{', '}}', '{{1}}', '{{ name }}', ' ', '{', '}', 'a', '_'], 30);
    await check(300, text, fc.array(fc.string(), { maxLength: 3 }), (body, values) => {
      templateVariables(body);
      renderTemplate(
        {
          name: 't',
          language: 'en',
          components: [
            { type: 'BODY', text: body },
            { type: 'header', text: body },
          ],
        } as never,
        values,
      );
    });
    await check(20, tokens(['{{', '{{ ', 'a', ' }', '}}'], 5), (unit) => {
      expectFast(() => templateVariables(repeatTo(unit)), 'templateVariables');
    });
  });

  it('file names and kinds from any URL or MIME type', async () => {
    const url = fc.oneof(fc.webUrl({ withQueryParameters: true, withFragments: true }), fc.string());
    await check(400, url, fc.string(), (link, mime) => {
      const name = fileNameFromUrl(link);
      expect(typeof name).toBe('string');
      expect(name).not.toMatch(/[/\\\0]/);
      fileKindOf(link);
      fileKindOfMime(mime);
      telegramFileRoute({ kind: 'document', url: link } as never);
      telegramFileRoute({ kind: 'photo', name: mime } as never);
    });
  });
});
