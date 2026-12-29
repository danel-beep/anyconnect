import { createHmac } from 'node:crypto';
import { z } from 'zod';
import {
  type AttachmentKind,
  DeliveryError,
  type DeliveryUpdate,
  type DirectTransport,
  type FileRules,
  type InboundAttachment,
  type InboundMessage,
  type MessagingPort,
  type OutboundFile,
  type OutboundJob,
  type TemplateMessage,
} from '../messaging.js';
import {
  conversationInstructions,
  messengerActions,
  messengerUiTexts,
  pacingConfig,
} from '../messaging-actions.js';
import { deliveryFetch, readJson, secretsEqual } from '../messaging-http.js';
import { type AccountContext, type ActionFactory, ConnectorError, defineConnector } from '../sdk.js';
import { listOf, opt, unixSeconds } from './shared/payload.js';

const config = z.object({
  mode: z
    .enum(['cloud'])
    .default('cloud')
    .describe('How the number is connected: cloud = the official WhatsApp Cloud API (Meta)'),
  phoneNumberId: z
    .string()
    .trim()
    .regex(/^\d{5,25}$/, 'digits only')
    .optional()
    .describe('Phone number ID from Meta'),
  wabaId: z
    .string()
    .trim()
    .regex(/^\d{5,25}$/, 'digits only')
    .optional()
    .describe('WhatsApp Business Account ID: the hub then subscribes its webhook itself'),
  graphApiUrl: z
    .url({ protocol: /^https?$/ })
    .default('https://graph.facebook.com')
    .describe('Graph API address'),
  apiVersion: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default('v23.0')
    .describe('Graph API version'),
  pacing: pacingConfig.optional(),
});

const credentials = z.object({
  accessToken: z.string().trim().min(20).optional().describe('Permanent access token of a Meta system user'),
  appSecret: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{32}$/i, 'expected the 32-character App Secret')
    .optional()
    .describe('App Secret of the Meta app (verifies webhook signatures)'),
});

type Config = z.output<typeof config>;
type Credentials = z.output<typeof credentials>;
type Ctx = AccountContext<Config, Credentials>;

function graph(ctx: Ctx, path: string): string {
  return `${ctx.config.graphApiUrl.replace(/\/+$/, '')}/${ctx.config.apiVersion}/${path}`;
}

function token(ctx: Ctx): string {
  if (!ctx.credentials.accessToken)
    throw new ConnectorError('auth', 'The access token is not set for this account.');
  return ctx.credentials.accessToken;
}

function phoneNumberId(ctx: Ctx): string {
  if (!ctx.config.phoneNumberId)
    throw new ConnectorError('invalid_input', 'Phone number ID is not set for this account.');
  return ctx.config.phoneNumberId;
}

interface GraphError {
  error?: { message?: string; code?: number; error_subcode?: number; error_data?: { details?: string } };
}

/** Maps Cloud API error codes (https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes). */
function graphError(status: number, body: GraphError): DeliveryError {
  const code = body.error?.code;
  const message =
    [body.error?.message, body.error?.error_data?.details].filter(Boolean).join(': ') || `HTTP ${status}`;
  if (code === 190 || status === 401)
    return new DeliveryError('auth', `Meta rejected the access token: ${message}`);
  if (code === 131047) {
    return new DeliveryError(
      'rejected',
      'More than 24 hours passed since the person last wrote: WhatsApp only allows an approved template now.',
    );
  }
  if (code === 131048 || code === 368) return new DeliveryError('spam_warning', message);
  if (code === 130429 || code === 131056 || code === 80007 || code === 4 || status === 429) {
    return new DeliveryError('rate_limited', message, { retryAfterSeconds: code === 131056 ? 6 : 60 });
  }
  if (status >= 500 || code === 1 || code === 2 || code === 131000)
    return new DeliveryError('transient', message);
  return new DeliveryError('rejected', message);
}

async function callGraph<T>(ctx: Ctx, method: string, path: string, body?: unknown): Promise<T> {
  const response = await deliveryFetch(ctx.fetch, graph(ctx, path), {
    method,
    headers: {
      authorization: `Bearer ${token(ctx)}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: ctx.signal,
  });
  const json = await readJson(response);
  if (!response.ok) throw graphError(response.status, json as GraphError);
  return json as T;
}

async function callGraphForAction<T>(ctx: Ctx, method: string, path: string, body?: unknown): Promise<T> {
  try {
    return await callGraph<T>(ctx, method, path, body);
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error;
    const kind = error.kind === 'auth' ? 'auth' : error.kind === 'rejected' ? 'invalid_input' : 'upstream';
    throw new ConnectorError(kind, error.message, { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Webhook payloads
// ---------------------------------------------------------------------------

// Webhook payloads are read through these schemas, not cast: whatever shape Meta sends, a message
// or status comes out well formed or not at all (see `shared/payload.ts`).
const WaMedia = z.looseObject({
  id: z.string().min(1),
  mime_type: opt(z.string()),
  caption: opt(z.string()),
  filename: opt(z.string()),
});
type WaMedia = z.output<typeof WaMedia>;
const WaMessage = z.looseObject({
  from: z.string().min(1),
  id: z.string().min(1),
  timestamp: unixSeconds,
  type: opt(z.string()),
  text: opt(z.looseObject({ body: opt(z.string()) })),
  image: opt(WaMedia),
  video: opt(WaMedia),
  audio: opt(WaMedia.extend({ voice: opt(z.boolean()) })),
  document: opt(WaMedia),
  sticker: opt(WaMedia),
  location: opt(
    z.looseObject({
      latitude: z.number(),
      longitude: z.number(),
      name: opt(z.string()),
      address: opt(z.string()),
    }),
  ),
  contacts: opt(
    listOf(
      z.looseObject({
        name: opt(z.looseObject({ formatted_name: opt(z.string()) })),
        phones: opt(listOf(z.looseObject({ phone: opt(z.string()) }))),
      }),
    ),
  ),
  button: opt(z.looseObject({ text: opt(z.string()) })),
  interactive: opt(
    z.looseObject({
      button_reply: opt(z.looseObject({ title: opt(z.string()) })),
      list_reply: opt(z.looseObject({ title: opt(z.string()) })),
    }),
  ),
  reaction: opt(z.looseObject({ emoji: opt(z.string()), message_id: opt(z.string()) })),
  context: opt(z.looseObject({ id: opt(z.string()) })),
});
type WaMessage = z.output<typeof WaMessage>;
const WaStatus = z.looseObject({
  id: z.string().min(1),
  status: z.string(),
  recipient_id: z.string().min(1),
  errors: opt(
    listOf(
      z.looseObject({
        code: opt(z.number()),
        title: opt(z.string()),
        message: opt(z.string()),
        error_data: opt(z.looseObject({ details: opt(z.string()) })),
      }),
    ),
  ),
});
const WaValue = z.looseObject({
  messaging_product: opt(z.string()),
  metadata: opt(z.looseObject({ phone_number_id: opt(z.string()), display_phone_number: opt(z.string()) })),
  contacts: opt(
    listOf(z.looseObject({ wa_id: z.string(), profile: opt(z.looseObject({ name: opt(z.string()) })) })),
  ),
  messages: opt(listOf(WaMessage)),
  statuses: opt(listOf(WaStatus)),
});
const WaWebhook = z
  .looseObject({
    object: opt(z.string()),
    entry: listOf(
      z.looseObject({
        changes: listOf(z.looseObject({ field: opt(z.string()), value: opt(WaValue) })),
      }),
    ),
  })
  .catch({ entry: [] });

function waAttachments(message: WaMessage): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  const add = (kind: AttachmentKind, media: WaMedia | undefined) => {
    if (!media) return;
    out.push({
      externalId: media.id,
      kind,
      ...(media.filename ? { name: media.filename } : {}),
      ...(media.mime_type ? { mimeType: media.mime_type.split(';')[0]! } : {}),
      locator: { mediaId: media.id },
    });
  };
  add('photo', message.image);
  add('video', message.video);
  add(message.audio?.voice ? 'voice' : 'audio', message.audio);
  add('document', message.document);
  add('sticker', message.sticker);
  return out;
}

function waText(message: WaMessage): string {
  const media = message.image ?? message.video ?? message.document;
  const parts = [
    message.text?.body,
    media?.caption,
    message.button?.text,
    message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title,
    message.reaction?.emoji ? `[reaction ${message.reaction.emoji}]` : undefined,
    message.location
      ? `[location ${message.location.latitude}, ${message.location.longitude}${message.location.name ? ` ${message.location.name}` : ''}]`
      : undefined,
    ...(message.contacts ?? []).map(
      (c) => `[contact ${c.name?.formatted_name ?? ''} ${c.phones?.[0]?.phone ?? ''}]`,
    ),
  ];
  return parts.filter(Boolean).join(' ');
}

/** Delivery reports of the number's own messages (sent, delivered, read, failed with the reason). */
export function cloudWebhookToStatuses(
  body: unknown,
  ownPhoneNumberId: string | undefined,
): DeliveryUpdate[] {
  const payload = WaWebhook.parse(body);
  const out: DeliveryUpdate[] = [];
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      const value = change.value;
      if (change.field !== 'messages' || !value?.statuses) continue;
      const number = value.metadata?.phone_number_id;
      if (ownPhoneNumberId && number && number !== ownPhoneNumberId) continue;
      for (const status of value.statuses) {
        if (!['sent', 'delivered', 'read', 'failed'].includes(status.status)) continue;
        const error = status.errors?.[0];
        out.push({
          chatExternalId: status.recipient_id,
          messageExternalId: status.id,
          state: status.status as DeliveryUpdate['state'],
          ...(error
            ? {
                error: [error.title ?? error.message, error.error_data?.details].filter(Boolean).join(': '),
              }
            : {}),
        });
      }
    }
  }
  return out;
}

export function cloudWebhookToMessages(
  body: unknown,
  ownPhoneNumberId: string | undefined,
): InboundMessage[] {
  const payload = WaWebhook.parse(body);
  const out: InboundMessage[] = [];
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      const value = change.value;
      if (change.field !== 'messages' || !value?.messages) continue;
      if (
        ownPhoneNumberId &&
        value.metadata?.phone_number_id &&
        value.metadata.phone_number_id !== ownPhoneNumberId
      ) {
        continue; // Another number of the same business account.
      }
      for (const message of value.messages) {
        const name = value.contacts?.find((c) => c.wa_id === message.from)?.profile?.name;
        out.push({
          chat: { externalId: message.from, kind: 'direct', title: name ?? `+${message.from}` },
          externalId: message.id,
          direction: 'in',
          sentAt: new Date(message.timestamp * 1000),
          sender: { externalId: `+${message.from}`, ...(name ? { name } : {}) },
          text: waText(message),
          ...(message.context?.id ? { replyToExternalId: message.context.id } : {}),
          attachments: waAttachments(message),
        });
      }
    }
  }
  return out;
}

function verifySignature(body: string, header: string | undefined, appSecret: string): boolean {
  const expected = `sha256=${createHmac('sha256', appSecret).update(body, 'utf8').digest('hex')}`;
  return secretsEqual(header?.toLowerCase(), expected);
}

const MB = 1_048_576;

/**
 * What the Cloud API takes ("Supported media types" in Meta's docs): JPEG/PNG images up to 5 MB,
 * MP4/3GPP video and common audio up to 16 MB, documents up to 100 MB. Smaller files of other
 * types still go, as documents.
 */
const WHATSAPP_FILES: FileRules = {
  maxBytes: 100 * MB,
  photo: { maxBytes: 5 * MB, mimeTypes: ['image/jpeg', 'image/png'] },
  video: { maxBytes: 16 * MB, mimeTypes: ['video/mp4', 'video/3gpp'] },
  audio: {
    maxBytes: 16 * MB,
    mimeTypes: ['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg'],
  },
};

const MEDIA_TYPES = { photo: 'image', video: 'video', audio: 'audio', document: 'document' } as const;

/**
 * Uploads a file the hub keeps to WhatsApp's media store (messages then refer to it by id; WhatsApp
 * keeps it 30 days).
 */
async function uploadMedia(ctx: Ctx, file: OutboundFile & { data: Uint8Array }): Promise<string> {
  const mimeType = file.mimeType ?? 'application/octet-stream';
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append(
    'file',
    new Blob([file.data as Uint8Array<ArrayBuffer>], { type: mimeType }),
    file.name ?? 'file',
  );
  const response = await deliveryFetch(ctx.fetch, graph(ctx, `${phoneNumberId(ctx)}/media`), {
    method: 'POST',
    headers: { authorization: `Bearer ${token(ctx)}` },
    body: form,
    signal: ctx.signal,
  });
  const json = (await readJson(response)) as { id?: string } & GraphError;
  if (!response.ok) throw graphError(response.status, json);
  if (!json.id) throw new DeliveryError('transient', 'WhatsApp did not return a media id');
  return json.id;
}

function messageContent(job: OutboundJob, mediaId?: string) {
  if (job.file) {
    const type = MEDIA_TYPES[job.file.kind];
    return {
      type,
      [type]: {
        ...(mediaId ? { id: mediaId } : { link: job.file.url }),
        ...(job.text && type !== 'audio' ? { caption: job.text } : {}),
        ...(type === 'document' && job.file.name ? { filename: job.file.name } : {}),
      },
    };
  }
  if (!job.template) return { type: 'text', text: { body: job.text, preview_url: false } };
  const parameters = job.template.parameters ?? [];
  return {
    type: 'template',
    template: {
      name: job.template.name,
      language: { code: job.template.language },
      ...(parameters.length
        ? {
            components: [
              {
                type: 'body',
                parameters: parameters.map((p) => ({
                  type: 'text',
                  text: p.value,
                  ...(p.name ? { parameter_name: p.name } : {}),
                })),
              },
            ],
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Message templates
// ---------------------------------------------------------------------------

interface WaTemplateComponent {
  type: string;
  format?: string;
  text?: string;
  buttons?: { type?: string; text?: string; url?: string }[];
}
interface WaTemplate {
  name: string;
  language: string;
  status?: string;
  category?: string;
  parameter_format?: string;
  components?: WaTemplateComponent[];
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** Variable names of a template text in order of first appearance ("1", "2" or named). */
export function templateVariables(text: string | undefined): string[] {
  return [...new Set([...(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/** What a template needs that the hub cannot fill yet (media headers, header or button variables). */
function unsupportedParts(template: WaTemplate): string | undefined {
  for (const c of template.components ?? []) {
    const type = c.type.toUpperCase();
    if (type === 'HEADER' && c.format && c.format.toUpperCase() !== 'TEXT')
      return `a ${c.format.toLowerCase()} header`;
    if (type === 'HEADER' && templateVariables(c.text).length) return 'header variables';
    if (type === 'BUTTONS' && c.buttons?.some((b) => templateVariables(b.url).length))
      return 'button variables';
  }
  return undefined;
}

function templateBody(template: WaTemplate): string {
  return template.components?.find((c) => c.type.toUpperCase() === 'BODY')?.text ?? '';
}

/** The text a template sends, for the hub's copy of the chat. */
export function renderTemplate(template: WaTemplate, values: string[]): string {
  const names = templateVariables(templateBody(template));
  const header = template.components?.find((c) => c.type.toUpperCase() === 'HEADER')?.text;
  const body = templateBody(template).replace(
    PLACEHOLDER,
    (_, name: string) => values[names.indexOf(name)] ?? '',
  );
  return [header, body].filter(Boolean).join('\n\n');
}

function wabaId(ctx: Ctx): string {
  if (!ctx.config.wabaId) {
    throw new ConnectorError(
      'invalid_input',
      'Templates need the WhatsApp Business Account ID: add it in the account settings.',
    );
  }
  return ctx.config.wabaId;
}

const TEMPLATE_FIELDS = 'name,language,status,category,parameter_format,components';

async function fetchTemplates(ctx: Ctx, name?: string): Promise<WaTemplate[]> {
  const query = new URLSearchParams({ fields: TEMPLATE_FIELDS, limit: '100', ...(name ? { name } : {}) });
  const page = await callGraphForAction<{ data?: WaTemplate[] }>(
    ctx,
    'GET',
    `${wabaId(ctx)}/message_templates?${query}`,
  );
  return (page.data ?? []).filter((t) => !name || t.name === name);
}

function templateActions(action: ActionFactory<Config, Credentials>, port: MessagingPort) {
  return [
    action({
      name: 'list_templates',
      title: 'List message templates',
      description:
        'Lists the approved message templates of this WhatsApp Business number with their variables. A template is the only way to write first or more than 24 hours after the person last wrote; send one with send_template.',
      input: z.object({
        query: z.string().trim().max(100).optional().describe('Part of the template name'),
      }),
      hints: { readOnly: true, openWorld: true },
      run: async (input, ctx) => {
        const query = input.query?.toLowerCase();
        const templates = (await fetchTemplates(ctx)).filter(
          (t) => (t.status ?? 'APPROVED').toUpperCase() === 'APPROVED' && (!query || t.name.includes(query)),
        );
        return {
          templates: templates.map((t) => {
            const unsupported = unsupportedParts(t);
            return {
              name: t.name,
              language: t.language,
              ...(t.category ? { category: t.category.toLowerCase() } : {}),
              text: renderTemplate(t, []),
              variables: templateVariables(templateBody(t)),
              ...(unsupported ? { note: `Cannot be sent from here yet: needs ${unsupported}.` } : {}),
            };
          }),
        };
      },
    }),
    action({
      name: 'send_template',
      title: 'Send message template',
      description:
        "Sends an approved WhatsApp template (see list_templates) to a chat or a phone number, through the same paced queue as send. Use it to write first or after the 24-hour reply window closed. Writing to someone who never wrote to this number needs the user's explicit approval.",
      input: z.object({
        chat: z.string().max(64).optional().describe('Chat id from list_chats'),
        to: z
          .string()
          .max(64)
          .optional()
          .describe('Phone number in international format, for a new conversation'),
        template: z.string().trim().min(1).max(512).describe('Template name from list_templates'),
        language: z
          .string()
          .trim()
          .max(15)
          .optional()
          .describe('Template language, e.g. en_US (when it has several)'),
        variables: z
          .array(z.string().trim().min(1).max(1024))
          .max(30)
          .optional()
          .describe('Values for the template variables, in the order list_templates gives'),
      }),
      hints: { readOnly: false, destructive: false, openWorld: true },
      risk: 'dangerous',
      assessRisk: async (input, ctx) => {
        const known = input.chat
          ? await port
              .forAccount(ctx.account.id)
              .isKnownContact(input.chat)
              .catch(() => true)
          : false;
        return known
          ? undefined
          : { risk: 'dangerous', reason: 'First message to someone who never wrote to this WhatsApp number' };
      },
      run: async (input, ctx) => {
        if (!input.chat && !input.to) throw new ConnectorError('invalid_input', 'Pass chat or to.');
        const candidates = (await fetchTemplates(ctx, input.template)).filter(
          (t) => (t.status ?? 'APPROVED').toUpperCase() === 'APPROVED',
        );
        const matching = input.language
          ? candidates.filter((t) => t.language === input.language)
          : candidates;
        if (matching.length === 0) {
          throw new ConnectorError(
            'not_found',
            candidates.length
              ? `Template "${input.template}" has no approved ${input.language} version; languages: ${candidates.map((t) => t.language).join(', ')}.`
              : `No approved template "${input.template}". Check list_templates.`,
          );
        }
        if (matching.length > 1) {
          throw new ConnectorError(
            'invalid_input',
            `Template "${input.template}" exists in several languages (${matching.map((t) => t.language).join(', ')}): pass language.`,
          );
        }
        const template = matching[0]!;
        const unsupported = unsupportedParts(template);
        if (unsupported) {
          throw new ConnectorError(
            'invalid_input',
            `Template "${template.name}" needs ${unsupported}, which cannot be sent from here yet.`,
          );
        }
        const names = templateVariables(templateBody(template));
        const values = input.variables ?? [];
        if (values.length !== names.length) {
          throw new ConnectorError(
            'invalid_input',
            `Template "${template.name}" takes ${names.length} variable(s) (${names.join(', ') || 'none'}), got ${values.length}.`,
          );
        }
        const named = (template.parameter_format ?? '').toUpperCase() === 'NAMED';
        const message: TemplateMessage = {
          name: template.name,
          language: template.language,
          ...(names.length
            ? { parameters: names.map((name, i) => ({ value: values[i]!, ...(named ? { name } : {}) })) }
            : {}),
        };
        const result = await port.forAccount(ctx.account.id).send({
          ...(input.chat ? { chatId: input.chat } : { to: input.to! }),
          text: renderTemplate(template, values),
          template: message,
        });
        if (result.status === 'failed')
          throw new ConnectorError('upstream', `Not sent: ${result.error ?? 'unknown error'}`);
        return {
          id: result.messageId ?? result.jobId,
          status: result.status,
          ...(result.sentAt ? { date: result.sentAt } : {}),
          ...(result.eta ? { eta: result.eta } : {}),
          ...(result.error ? { note: result.error } : {}),
          ...(result.status === 'uncertain'
            ? { note: 'Delivery could not be confirmed. Check the chat with read_chat before sending again.' }
            : {}),
          ...(result.deduplicated ? { deduplicated: true } : {}),
        };
      },
    }),
  ];
}

const cloudTransport: DirectTransport<Config, Credentials> = {
  kind: 'direct',
  // No idempotency key in the Cloud API: an interrupted send is reported, never repeated.
  idempotentSend: false,
  templates: true,
  files: WHATSAPP_FILES,
  captionless: ['audio'],

  async send(job, ctx) {
    if (job.kind === 'mark_read') {
      if (!job.upToExternalId) return undefined;
      await callGraph(ctx, 'POST', `${phoneNumberId(ctx)}/messages`, {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: job.upToExternalId,
      });
      return undefined;
    }
    const file = job.file;
    const mediaId = file?.data ? await uploadMedia(ctx, { ...file, data: file.data }) : undefined;
    const result = await callGraph<{ messages?: { id: string }[] }>(
      ctx,
      'POST',
      `${phoneNumberId(ctx)}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: job.chat.externalId,
        ...messageContent(job, mediaId),
        ...(job.replyToExternalId ? { context: { message_id: job.replyToExternalId } } : {}),
      },
    );
    const id = result.messages?.[0]?.id;
    if (!id) throw new DeliveryError('rejected', 'WhatsApp did not return a message id');
    return { externalId: id, sentAt: new Date() };
  },

  async resolveRecipient(to) {
    const digits = to.replace(/[\s()+-]/g, '');
    if (!/^\d{7,15}$/.test(digits)) {
      throw new ConnectorError(
        'invalid_input',
        'Pass the phone number in international format, e.g. +79991234567.',
      );
    }
    return { externalId: digits, kind: 'direct', title: `+${digits}` };
  },

  async download(attachment, ctx) {
    const mediaId =
      (attachment.locator as { mediaId?: string } | undefined)?.mediaId ?? attachment.externalId;
    const media = await callGraphForAction<{ url?: string; mime_type?: string }>(ctx, 'GET', mediaId);
    if (!media.url)
      throw new ConnectorError(
        'not_found',
        'This file is no longer available (WhatsApp keeps media for 30 days).',
      );
    const response = await ctx.fetch(media.url, {
      headers: { authorization: `Bearer ${token(ctx)}` },
      signal: ctx.signal,
    });
    if (!response.ok)
      throw new ConnectorError('upstream', `WhatsApp media download failed (${response.status})`);
    return {
      data: new Uint8Array(await response.arrayBuffer()),
      mimeType: (media.mime_type ?? response.headers.get('content-type') ?? 'application/octet-stream').split(
        ';',
      )[0]!,
    };
  },

  webhook: {
    async handle(request, ctx, hook) {
      if (request.method === 'GET') {
        // Meta's subscription handshake.
        if (
          request.query['hub.mode'] === 'subscribe' &&
          secretsEqual(request.query['hub.verify_token'], hook.secret)
        ) {
          return { status: 200, body: request.query['hub.challenge'] ?? '', contentType: 'text/plain' };
        }
        return { status: 403 };
      }
      if (request.method !== 'POST') return { status: 405 };
      const appSecret = ctx.credentials.appSecret;
      if (!appSecret || !verifySignature(request.body, request.headers['x-hub-signature-256'], appSecret)) {
        return { status: 401 };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(request.body);
      } catch {
        return { status: 400 };
      }
      const messages = cloudWebhookToMessages(payload, ctx.config.phoneNumberId);
      if (messages.length) await hook.ingest(messages);
      const statuses = cloudWebhookToStatuses(payload, ctx.config.phoneNumberId);
      if (statuses.length) await hook.delivery(statuses);
      return { status: 200, body: 'ok' };
    },
  },
};

export function createWhatsAppConnector(port: MessagingPort) {
  return defineConnector({
    id: 'whatsapp',
    name: 'WhatsApp',
    description:
      'WhatsApp messages: read and search chats, see what is new, reply and write. Any number of numbers.',
    version: '1.0.0',
    homepage: 'https://www.whatsapp.com',
    instructions:
      "WhatsApp tools read from the hub's synced copy of the chats. Find chats with whatsapp_list_chats, then read or send by chat id. " +
      'Cloud API numbers can reply freely only within 24 hours after the person last wrote. Before writing to someone new, ask the user. ' +
      conversationInstructions('whatsapp'),
    config,
    credentials,
    messenger: {
      transport: () => cloudTransport,
      pacing: () => ({
        perMinute: 30,
        perHour: 1_000,
        perDay: 10_000,
        minGapMs: 200,
        maxGapMs: 800,
        typing: false,
      }),
    },
    async test(ctx) {
      const number = await callGraphForAction<{ display_phone_number?: string; verified_name?: string }>(
        ctx,
        'GET',
        `${phoneNumberId(ctx)}?fields=display_phone_number,verified_name`,
      );
      if (!ctx.credentials.appSecret) {
        return { ok: false, message: 'Set the App Secret: without it incoming messages cannot be verified.' };
      }
      const hook = port.forAccount(ctx.account.id).webhook();
      if (ctx.config.wabaId) {
        await callGraphForAction(ctx, 'POST', `${ctx.config.wabaId}/subscribed_apps`, {
          override_callback_uri: hook.url,
          verify_token: hook.secret,
        });
      }
      return {
        ok: true,
        identity: number.display_phone_number ?? number.verified_name ?? phoneNumberId(ctx),
        ...(ctx.config.wabaId
          ? {}
          : {
              message:
                'Add the WhatsApp Business Account ID with Reconnect: Manyplug then turns on incoming messages by itself.',
            }),
      };
    },
    ui: {
      primaryFields: ['phoneNumberId', 'wabaId', 'accessToken', 'appSecret'],
      locales: {
        ru: {
          description:
            'Ваш номер WhatsApp Business через официальный Cloud API от Meta: ИИ читает чаты с клиентами, ищет по ним и отвечает.',
          setup: {
            form: {
              summary:
                'Вы создаёте бесплатное приложение в Meta for Developers, копируете из него четыре значения и вставляете их сюда.',
              minutes: 20,
              needs: [
                'Аккаунт Facebook, чтобы войти в Meta for Developers',
                'Бизнес-портфолио Meta (его можно бесплатно создать по ходу настройки)',
                'Номер для WhatsApp Business, который не используется в приложении WhatsApp, или бесплатный тестовый номер Meta, чтобы попробовать',
              ],
              notice:
                'Так подключается номер **WhatsApp Business** через официальный Cloud API от Meta: ИИ читает сообщения, которые клиенты пишут на этот номер, и отвечает на них. Ваш личный WhatsApp на телефоне так не подключить.',
              steps: [
                {
                  text: 'Откройте Meta for Developers, нажмите **Create app**, выберите сценарий **Connect with customers through WhatsApp** и пройдите мастер до конца.',
                  link: { label: 'Открыть Meta for Developers', url: 'https://developers.facebook.com/apps' },
                },
                {
                  text: 'В меню приложения слева откройте **WhatsApp → API Setup**. В поле **From** выберите свой номер (или оставьте тестовый) и скопируйте **Phone number ID** и **WhatsApp Business Account ID**.',
                  fills: ['phoneNumberId', 'wabaId'],
                },
                {
                  text: 'Откройте **System users** в настройках бизнес-портфолио (кнопка ниже), нажмите **Add**, назовите пользователя Manyplug, выберите роль **Admin** и нажмите **Create system user**.',
                  link: {
                    label: 'Открыть System users',
                    url: 'https://business.facebook.com/settings/system-users',
                  },
                },
                {
                  text: 'Нажмите на нового пользователя **Manyplug**, затем **Assign assets**. В **Apps** выберите своё приложение, включите **Manage app** и нажмите **Save**.',
                },
                {
                  text: 'Снова нажмите **Assign assets**. В **WhatsApp accounts** выберите аккаунт из шага 2 (у тестового номера — **Test WhatsApp Business Account**), включите **Full control** и нажмите **Save**.',
                },
                {
                  text: 'Нажмите **Generate token**, выберите приложение, срок действия **Never**, отметьте **whatsapp_business_messaging** и **whatsapp_business_management** и скопируйте токен.',
                  fills: ['accessToken'],
                },
                {
                  text: 'Вернитесь в приложение, откройте **App settings → Basic**, нажмите **Show** рядом с **App secret** (Meta попросит пароль от Facebook) и скопируйте его.',
                  fills: ['appSecret'],
                },
                {
                  text: 'Нажмите **Подключить**. Manyplug проверит номер и сам включит приём входящих сообщений.',
                },
              ],
              tips: [
                'Пробуете тестовый номер Meta? Добавьте свой телефон на странице **API Setup** в **To → Manage phone number list**: тестовый номер пишет только на номера из этого списка.',
                'Свободно писать можно только в течение 24 часов после последнего сообщения клиента. После этого WhatsApp пропускает только одобренные шаблоны.',
                'Шаблоны Meta тарифицирует по своим ценам: перед отправкой добавьте способ оплаты в WhatsApp Manager.',
                'Чтобы отозвать доступ, откройте системного пользователя в настройках бизнес-портфолио и нажмите **Revoke tokens** или удалите аккаунт здесь.',
              ],
              problems: [
                {
                  problem: '«Meta rejected the access token»',
                  fix: 'Скорее всего, это временный токен со страницы API Setup или токен без нужного права. Создайте новый, как в шаге 6 (срок **Never**, оба права отмечены), и вставьте его через **Переподключить**.',
                },
                {
                  problem: '«Set the App Secret»',
                  fix: 'Скопируйте **App secret** из **App settings → Basic** (шаг 7) и вставьте его в форму.',
                },
                {
                  problem: 'Сообщения клиентов не появляются',
                  fix: 'Проверьте, что поле **WhatsApp Business Account ID** заполнено, и нажмите **Проверить** на странице аккаунта: Manyplug заново включит приём сообщений.',
                },
                {
                  problem: 'При отправке появляется ошибка «Recipient phone number not in allowed list»',
                  fix: 'С тестового номера можно писать только на 5 номеров, добавленных на странице **API Setup** в **To → Manage phone number list**. Добавьте номер туда (ему придёт код для подтверждения) или подключите свой номер.',
                },
                {
                  problem: 'В **Assign assets** нет моего приложения или аккаунта WhatsApp',
                  fix: 'Переключитесь на бизнес-портфолио, выбранное в шаге 1 (слева вверху в настройках), и создайте системного пользователя там.',
                },
                {
                  problem: 'Моего номера нет в списке **From**',
                  fix: 'Добавьте его внизу страницы **API Setup** кнопкой **Add phone number** и введите код, который Meta пришлёт по SMS или звонком. Номер из приложения WhatsApp сначала нужно удалить из него. Затем Meta проверяет отображаемое имя, обычно за день-два.',
                },
              ],
            },
          },
          prompts: [
            'Какие клиенты написали в WhatsApp сегодня и ждут ответа?',
            'Найди сообщения про возврат за неделю.',
            'Ответь Ивану, что доставка будет завтра.',
          ],
          fields: {
            mode: { label: 'Как подключить', options: { cloud: 'Cloud API (Meta)' } },
            phoneNumberId: { label: 'Phone number ID' },
            wabaId: {
              label: 'WhatsApp Business Account ID',
              hint: 'С ним Manyplug сам включит приём входящих сообщений.',
            },
            graphApiUrl: { label: 'Адрес Graph API' },
            apiVersion: { label: 'Версия Graph API' },
            accessToken: {
              label: 'Токен доступа',
              hint: 'Токен системного пользователя со сроком Never (шаг 6).',
            },
            appSecret: { label: 'App Secret', hint: 'Нужен, чтобы проверять, что сообщения пришли от Meta.' },
            pacing: texts.ru.pacing,
          },
          actions: {
            ...texts.ru.actions,
            list_templates: {
              title: 'Шаблоны сообщений',
              description: 'Одобренные шаблоны номера и их переменные.',
            },
            send_template: {
              title: 'Отправка шаблона',
              description:
                'Пишет шаблоном, когда прошло больше 24 часов или человек ещё не писал. Через ту же очередь; новому человеку — только с вашего согласия.',
            },
          },
        },
        en: {
          description:
            'Your WhatsApp Business number through Meta’s official Cloud API: the AI reads customer chats, searches them and replies.',
          setup: {
            form: {
              summary:
                'You create a free app in Meta for Developers, copy four values from it and paste them here.',
              minutes: 20,
              needs: [
                'A Facebook account to sign in to Meta for Developers',
                'A Meta business portfolio (you can create one for free during setup)',
                'A phone number for WhatsApp Business that is not used in the WhatsApp app, or Meta’s free test number to try it out',
              ],
              notice:
                'This connects a **WhatsApp Business** number through Meta’s official Cloud API: the AI reads and answers the messages customers send to that number. Your personal WhatsApp on your phone is not connected this way.',
              steps: [
                {
                  text: 'Open Meta for Developers, click **Create app**, pick the use case **Connect with customers through WhatsApp** and finish the wizard.',
                  link: { label: 'Open Meta for Developers', url: 'https://developers.facebook.com/apps' },
                },
                {
                  text: 'In the app’s left menu, open **WhatsApp → API Setup**. Under **From**, pick your number (or keep the test number) and copy the **Phone number ID** and the **WhatsApp Business Account ID**.',
                  fills: ['phoneNumberId', 'wabaId'],
                },
                {
                  text: 'Open **System users** in your business portfolio settings (button below), click **Add**, name the user Manyplug, choose the **Admin** role and click **Create system user**.',
                  link: {
                    label: 'Open System users',
                    url: 'https://business.facebook.com/settings/system-users',
                  },
                },
                {
                  text: 'Click the new **Manyplug** user, then **Assign assets**. Under **Apps** pick your app, turn on **Manage app** and click **Save**.',
                },
                {
                  text: 'Click **Assign assets** again. Under **WhatsApp accounts** pick the account from step 2 (for the test number, **Test WhatsApp Business Account**), turn on **Full control** and click **Save**.',
                },
                {
                  text: 'Click **Generate token**, pick your app, set the expiry to **Never**, tick **whatsapp_business_messaging** and **whatsapp_business_management**, then copy the token.',
                  fills: ['accessToken'],
                },
                {
                  text: 'Back in the app, open **App settings → Basic**, click **Show** next to **App secret** (Meta asks for your Facebook password) and copy it.',
                  fills: ['appSecret'],
                },
                {
                  text: 'Click **Connect**. Manyplug checks the number and turns on incoming messages by itself.',
                },
              ],
              tips: [
                'Trying Meta’s test number? Add your own phone on **API Setup** under **To → Manage phone number list**: the test number only writes to numbers listed there.',
                'You can write freely only within 24 hours after the customer’s last message. After that, WhatsApp only lets approved templates through.',
                'Meta charges for template messages at its own rates: add a payment method in WhatsApp Manager before sending them.',
                'To cut access, open the system user in your business portfolio settings and click **Revoke tokens**, or remove the account here.',
              ],
              problems: [
                {
                  problem: '“Meta rejected the access token”',
                  fix: 'It is most likely the temporary token from API Setup, or a token without a permission. Create a new one as in step 6 (expiry **Never**, both permissions ticked) and paste it with **Reconnect**.',
                },
                {
                  problem: '“Set the App Secret”',
                  fix: 'Copy the **App secret** from **App settings → Basic** (step 7) and paste it into the form.',
                },
                {
                  problem: 'Messages from customers do not show up',
                  fix: 'Check that **WhatsApp Business Account ID** is filled in and click **Check** on the account page: Manyplug turns incoming messages on again.',
                },
                {
                  problem: 'Sending fails with “Recipient phone number not in allowed list”',
                  fix: 'The test number can only write to up to 5 numbers you add on the **API Setup** page under **To → Manage phone number list**. Add the number there (it gets a code to confirm) or connect your own number.',
                },
                {
                  problem: 'My app or WhatsApp account is missing in **Assign assets**',
                  fix: 'Switch to the business portfolio you picked in step 1 (top left in the settings) and create the system user there.',
                },
                {
                  problem: 'My number is not listed under **From**',
                  fix: 'Add it at the bottom of **API Setup** with **Add phone number** and enter the code Meta sends by SMS or call. A number used in the WhatsApp app has to be removed from it first. Meta then reviews the display name, usually within a day or two.',
                },
              ],
            },
          },
          prompts: [
            'Which customers wrote on WhatsApp today and still wait for an answer?',
            'Find messages about refunds from this week.',
            'Tell Ivan the delivery comes tomorrow.',
          ],
          fields: {
            mode: { label: 'How to connect', options: { cloud: 'Cloud API (Meta)' } },
            phoneNumberId: { label: 'Phone number ID' },
            wabaId: {
              label: 'WhatsApp Business Account ID',
              hint: 'With it, Manyplug turns on incoming messages by itself.',
            },
            graphApiUrl: { label: 'Graph API address' },
            apiVersion: { label: 'Graph API version' },
            accessToken: {
              label: 'Access token',
              hint: 'The system user token with the expiry Never (step 6).',
            },
            appSecret: { label: 'App Secret', hint: 'Used to check that messages really come from Meta.' },
            pacing: texts.en.pacing,
          },
          actions: {
            ...texts.en.actions,
            list_templates: {
              title: 'Message templates',
              description: 'Approved templates of the number and their variables.',
            },
            send_template: {
              title: 'Send a template',
              description:
                'Writes with a template when 24 hours have passed or the person has not written yet. Same queue; to someone new only with your approval.',
            },
          },
        },
      },
    },
    actions: (action) => [
      ...messengerActions(action, port, { serviceName: 'WhatsApp' }),
      ...templateActions(action, port),
    ],
  });
}

const texts = messengerUiTexts('WhatsApp');
