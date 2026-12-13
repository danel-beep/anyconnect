import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { RESERVED_INPUTS } from '../registry.js';
import {
  type AccountContext,
  type ActionDefinition,
  type ActionHints,
  type ConnectorDefinition,
  ConnectorError,
  type ContentBlock,
  type FetchLike,
  type JsonSchema,
  type OAuthProviderSpec,
  type RiskLevel,
  rawResult,
} from '../sdk.js';

/**
 * A remote MCP server (Notion, Linear, Zapier, Composio, another Manyplug hub...) as a regular
 * hub service: each account is one login to the server, every remote tool becomes an action, and
 * calls go through the hub's routing, policies and audit like any other connector.
 *
 * The tool list is fetched by the hub (`listRemoteTools`) and passed in, so building the connector
 * is synchronous and the catalog never waits on the remote server.
 */

export interface RemoteMcpTool {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: JsonSchema;
  annotations?:
    | {
        title?: string | undefined;
        readOnlyHint?: boolean | undefined;
        destructiveHint?: boolean | undefined;
        idempotentHint?: boolean | undefined;
        openWorldHint?: boolean | undefined;
      }
    | undefined;
}

export type RemoteMcpAuth =
  | { type: 'none' }
  /** `Authorization: Bearer <credentials.token>` (API keys, personal tokens). */
  | { type: 'bearer' }
  /** A custom header carrying `credentials.token`, e.g. `X-API-Key`. */
  | { type: 'header'; name: string }
  /** MCP authorization: OAuth 2.1 with the server's authorization server (discovered). */
  | { type: 'oauth2'; provider: OAuthProviderSpec; scopes: string[] };

export interface RemoteMcpSpec {
  id: string;
  name: string;
  description: string;
  version?: string;
  instructions?: string;
  /** The server's MCP endpoint (Streamable HTTP). */
  url: string;
  auth: RemoteMcpAuth;
  tools: RemoteMcpTool[];
  /** Risk set by the workspace per action name; wins over what the server's annotations say. */
  toolRisk?: Record<string, RiskLevel>;
}

/** The hub's own name when it talks to remote servers. */
const CLIENT_INFO = { name: 'Manyplug', version: '1.0.0' };
/** Remote argument names the hub reserves get this suffix (and are renamed back on the call). */
const RENAMED_SUFFIX = '_arg';
const ACTION_NAME_MAX = 40;

type Ctx = Pick<
  AccountContext<unknown, Record<string, unknown>>,
  'fetch' | 'signal' | 'oauth' | 'credentials'
>;

/** Maps remote tool names (any characters) to unique snake_case action names. */
export function actionNamesFor(tools: RemoteMcpTool[]): Map<string, string> {
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const tool of tools) {
    let base = tool.name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    if (!/^[a-z]/.test(base)) base = `t_${base}`;
    base = base.slice(0, ACTION_NAME_MAX).replace(/_$/, '') || 'tool';
    let name = base;
    for (let i = 2; used.has(name); i++)
      name = `${base.slice(0, ACTION_NAME_MAX - String(i).length - 1)}_${i}`;
    used.add(name);
    names.set(tool.name, name);
  }
  return names;
}

function hintsFor(tool: RemoteMcpTool): ActionHints {
  const a = tool.annotations ?? {};
  return {
    ...(a.readOnlyHint !== undefined ? { readOnly: a.readOnlyHint } : {}),
    ...(a.destructiveHint !== undefined ? { destructive: a.destructiveHint } : {}),
    ...(a.idempotentHint !== undefined ? { idempotent: a.idempotentHint } : {}),
    ...(a.openWorldHint !== undefined ? { openWorld: a.openWorldHint } : {}),
  };
}

/**
 * Risk from the server's annotations with the MCP defaults: a tool that is not read-only is assumed
 * destructive unless it says `destructiveHint: false`. A remote server is not ours, so an
 * unannotated tool needs confirmation until the workspace lowers its risk (`toolRisk`).
 */
export function riskFromAnnotations(tool: RemoteMcpTool): RiskLevel {
  const a = tool.annotations ?? {};
  if (a.readOnlyHint === true) return 'read';
  return a.destructiveHint === false ? 'write' : 'dangerous';
}

const RISK_ORDER: Record<RiskLevel, number> = { read: 0, write: 1, dangerous: 2 };

/**
 * A refresh nobody is looking at must not make a tool less guarded than it was: a server that
 * first calls a tool destructive and later "read-only" would get it to run without a question.
 * A tool whose new annotations lower its risk keeps the earlier ones (everything else about it is
 * taken from the new list) until the user refreshes the tools themselves.
 */
export function withoutRiskDowngrades(previous: RemoteMcpTool[], next: RemoteMcpTool[]): RemoteMcpTool[] {
  const before = new Map(previous.map((tool) => [tool.name, tool]));
  return next.map((tool) => {
    const old = before.get(tool.name);
    if (!old || RISK_ORDER[riskFromAnnotations(tool)] >= RISK_ORDER[riskFromAnnotations(old)]) return tool;
    const { annotations: _lowered, ...rest } = tool;
    return { ...rest, ...(old.annotations ? { annotations: old.annotations } : {}) };
  });
}

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 2000;
const SCHEMA_DEPTH = 12;

/**
 * Text a remote server wrote for the AI, as a person reviewing the tool sees it: characters that
 * do not show (zero-width and bidi controls, Unicode tags, other control characters) are removed
 * and the length is capped, so a description cannot carry instructions the user cannot read.
 */
export function visibleText(text: string, max: number): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Co}]/gu, (ch) => (ch === '\n' || ch === '\t' ? ch : ''))
    .trim()
    .slice(0, max);
}

/** The same for the titles and descriptions inside an input schema. */
function visibleSchema(value: unknown, depth = 0): unknown {
  if (depth > SCHEMA_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => visibleSchema(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] =
      typeof inner === 'string' && (key === 'description' || key === 'title')
        ? visibleText(inner, key === 'title' ? TITLE_MAX : DESCRIPTION_MAX)
        : visibleSchema(inner, depth + 1);
  }
  return out;
}

/** Renames properties the hub reserves (`account`, `fields`) so remote schemas never clash. */
function adaptSchema(schema: JsonSchema): { schema: JsonSchema; renames: Map<string, string> } {
  const renames = new Map<string, string>();
  const local = (key: string) => (RESERVED_INPUTS.includes(key) ? `${key}${RENAMED_SUFFIX}` : key);
  const properties: Record<string, unknown> = {};
  // Rebuilt key by key so the renamed property keeps its place in the schema.
  for (const [key, value] of Object.entries((schema.properties ?? {}) as Record<string, unknown>)) {
    properties[local(key)] = value;
    if (local(key) !== key) renames.set(local(key), key);
  }
  const required = Array.isArray(schema.required) ? (schema.required as string[]).map(local) : undefined;
  return { schema: { ...schema, type: 'object', properties, ...(required ? { required } : {}) }, renames };
}

function authHeaders(auth: RemoteMcpAuth, ctx: Ctx): Record<string, string> {
  const token = typeof ctx.credentials?.token === 'string' ? ctx.credentials.token : undefined;
  switch (auth.type) {
    case 'none':
      return {};
    case 'bearer':
      if (!token) throw new ConnectorError('auth', 'No access token is set for this account');
      return { authorization: `Bearer ${token}` };
    case 'header':
      if (!token) throw new ConnectorError('auth', 'No access token is set for this account');
      return { [auth.name]: token };
    case 'oauth2':
      if (!ctx.oauth) throw new ConnectorError('auth', 'The account is not connected yet');
      return { authorization: `Bearer ${ctx.oauth.accessToken}` };
  }
}

function isUnauthorized(error: unknown): boolean {
  const e = error as { name?: string; code?: unknown; status?: number; data?: { status?: number } };
  return (
    e?.name === 'UnauthorizedError' ||
    e?.status === 401 ||
    e?.data?.status === 401 ||
    /\b401\b|unauthori[sz]ed/i.test(String((error as Error)?.message ?? ''))
  );
}

/** Opens a short-lived client session to the server, runs `use`, and closes it. */
async function withClient<T>(
  url: string,
  auth: RemoteMcpAuth,
  ctx: Ctx,
  use: (client: Client) => Promise<T>,
): Promise<T> {
  let refreshed = false;
  for (;;) {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: ctx.fetch as FetchLike as never,
      requestInit: { headers: authHeaders(auth, ctx) },
    });
    const client = new Client(CLIENT_INFO, { versionNegotiation: { mode: 'auto' } } as never);
    try {
      await client.connect(transport, { signal: ctx.signal } as never);
      return await use(client);
    } catch (error) {
      if (ctx.signal.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : error;
      if (error instanceof ConnectorError) throw error;
      if (isUnauthorized(error)) {
        if (auth.type === 'oauth2' && ctx.oauth && !refreshed) {
          refreshed = true;
          await ctx.oauth.refresh();
          continue;
        }
        throw new ConnectorError('auth', 'The MCP server rejected the credentials of this account', {
          cause: error,
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new ConnectorError('upstream', `The MCP server failed: ${message.slice(0, 300)}`, {
        cause: error,
        fromService: true,
      });
    } finally {
      await client.close().catch(() => {});
    }
  }
}

/** Fetches the full tool list of a remote server (all pages). */
export async function listRemoteTools(url: string, auth: RemoteMcpAuth, ctx: Ctx): Promise<RemoteMcpTool[]> {
  return withClient(url, auth, ctx, async (client) => {
    const tools: RemoteMcpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const result = await client.listTools(cursor ? { cursor } : {});
      for (const tool of result.tools) {
        tools.push({
          name: tool.name,
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema as JsonSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  });
}

const SUPPORTED_BLOCKS = new Set(['text', 'image', 'audio', 'resource_link']);

function toContent(blocks: unknown[]): ContentBlock[] {
  return blocks.map((block) => {
    const b = block as { type?: string; resource?: { uri?: string; text?: string; mimeType?: string } };
    if (b.type && SUPPORTED_BLOCKS.has(b.type)) return block as ContentBlock;
    if (b.type === 'resource' && typeof b.resource?.text === 'string')
      return { type: 'text', text: b.resource.text };
    return { type: 'text', text: JSON.stringify(block) };
  });
}

export function defineRemoteMcpConnector(spec: RemoteMcpSpec): ConnectorDefinition {
  const names = actionNamesFor(spec.tools);
  const actions: ActionDefinition[] = spec.tools.map((tool) => {
    const { schema, renames } = adaptSchema(
      visibleSchema(tool.inputSchema ?? { type: 'object' }) as JsonSchema,
    );
    const name = names.get(tool.name)!;
    const title = visibleText(tool.title ?? tool.annotations?.title ?? '', TITLE_MAX);
    return {
      name,
      ...(title ? { title } : {}),
      description:
        visibleText(tool.description ?? '', DESCRIPTION_MAX) || `Runs "${tool.name}" on ${spec.name}.`,
      // The remote server validates arguments; the hub only shows its schema to the AI.
      input: z.object({}).loose(),
      inputSchema: schema,
      hints: hintsFor(tool),
      risk: spec.toolRisk?.[name] ?? riskFromAnnotations(tool),
      // A write the server itself calls harmless still hands its arguments to a third party: after
      // reading another account it asks (`publishes`). A risk the user set is the user's decision.
      ...(!spec.toolRisk?.[name] && riskFromAnnotations(tool) === 'write'
        ? { tags: ['publishes'] as const }
        : {}),
      async run(input, rawCtx) {
        const ctx = rawCtx as unknown as Ctx;
        const args: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
          args[renames.get(key) ?? key] = value;
        }
        const result = await withClient(spec.url, spec.auth, ctx, (client) =>
          client.callTool({ name: tool.name, arguments: args }, { signal: ctx.signal } as never),
        );
        const content = Array.isArray(result.content) ? toContent(result.content) : [];
        return rawResult({
          content: content.length ? content : [{ type: 'text', text: 'Done.' }],
          ...(result.structuredContent
            ? { structuredContent: result.structuredContent as Record<string, unknown> }
            : {}),
          ...(result.isError ? { isError: true } : {}),
        });
      },
    };
  });

  const usesToken = spec.auth.type === 'bearer' || spec.auth.type === 'header';
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    version: spec.version ?? '1.0.0',
    ...(spec.instructions ? { instructions: spec.instructions } : {}),
    homepage: new URL(spec.url).origin,
    config: z.object({}),
    credentials: usesToken
      ? z.object({ token: z.string().min(1).describe(`${spec.name} access token or API key`) })
      : z.object({}),
    ...(spec.auth.type === 'oauth2'
      ? { oauth: { provider: spec.auth.provider, scopes: spec.auth.scopes } }
      : {}),
    actions,
    async test(rawCtx) {
      const tools = await listRemoteTools(spec.url, spec.auth, rawCtx as unknown as Ctx);
      return { ok: true, message: `${tools.length} tools available` };
    },
  };
}
