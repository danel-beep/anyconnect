import {
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  type ElicitRequestFormParams,
  fromJsonSchema,
  inputRequired,
  type McpHttpHandler,
  McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { BRAND } from '../brand.js';
import type { ConnectorDefinition } from '../connectors/sdk.js';
import { principalFromAuthInfo } from '../core/auth.js';
import { aiSubjectFromMeta } from '../core/principal.js';
import type { WorkspaceAdmin } from '../core/workspace-admin.js';
import type { CatalogTool } from '../hub/catalog-types.js';
import type { Interaction } from '../hub/executor.js';
import type { Hub, ToolCallResult } from '../hub/hub.js';
import { buildVisitorCatalog, callVisitorTool } from '../hub/visitor.js';
import type { Logger } from '../logger.js';

type InputValidator = ReturnType<typeof fromJsonSchema<Record<string, unknown>>>;

const VALIDATOR_CACHE_LIMIT = 2000;
const validators = new Map<string, InputValidator>();

/**
 * `fromJsonSchema` compiles a JSON Schema validator up front. The MCP server is rebuilt on every
 * request, so compiled validators are cached by schema text (most recently used kept last).
 */
function inputValidator(schema: Record<string, unknown>): InputValidator {
  const key = JSON.stringify(schema);
  let validator = validators.get(key);
  if (validator) {
    validators.delete(key);
  } else {
    validator = fromJsonSchema<Record<string, unknown>>(schema);
    if (validators.size >= VALIDATOR_CACHE_LIMIT) {
      const oldest = validators.keys().next().value;
      if (oldest !== undefined) validators.delete(oldest);
    }
  }
  validators.set(key, validator);
  return validator;
}

/**
 * What the client can be asked during this call and what it answered. Only 2026-07-28 clients that
 * declare elicitation can be asked in the chat (multi round-trip); 2025-era stateless clients
 * cannot, and the hub falls back to Telegram or the web page.
 */
export function interactionOf(mcpReq: ServerContext['mcpReq']): Interaction {
  const envelope = mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined;
  const state = mcpReq.requestState();
  return {
    answers: mcpReq.inputResponses ?? {},
    ...(typeof state === 'string' ? { state } : {}),
    canAsk: Boolean(capabilities?.elicitation),
  };
}

/** A hub question becomes an MCP input-required result (elicitation); anything else passes through. */
export function toMcpResult(result: ToolCallResult) {
  const { question, ...rest } = result;
  if (!question) return rest;
  return inputRequired({
    inputRequests: {
      [question.key]: inputRequired.elicit({
        message: question.message,
        // The hub builds only flat primitive forms, which is what MCP elicitation allows.
        requestedSchema: question.schema as ElicitRequestFormParams['requestedSchema'],
      }),
    },
    requestState: question.state,
  });
}

/**
 * While a tool call runs, a client that sent a `progressToken` hears every `intervalMs` that the
 * work goes on (MCP progress: the value only grows, no total since the hub cannot know one). This
 * lets clients that reset their timeout on progress wait for long calls (`wait_for_reply`, slow
 * services), and on 2026-07-28 it switches the response to a stream whose keepalive frames hold
 * idle proxies open. Nothing is sent after the call ends or the client goes away.
 */
export async function withProgress<T>(
  mcpReq: Pick<ServerContext['mcpReq'], '_meta' | 'signal' | 'notify'>,
  intervalMs: number,
  run: () => Promise<T>,
): Promise<T> {
  const token = (mcpReq._meta as { progressToken?: unknown } | undefined)?.progressToken;
  if ((typeof token !== 'string' && typeof token !== 'number') || intervalMs <= 0) return run();
  const started = Date.now();
  let progress = 0;
  const timer = setInterval(() => {
    if (mcpReq.signal.aborted) return;
    progress += 1;
    const seconds = Math.round((Date.now() - started) / 1000);
    mcpReq
      .notify({
        method: 'notifications/progress',
        params: { progressToken: token, progress, message: `Still working (${seconds} s)` },
      })
      .catch(() => {});
  }, intervalMs);
  timer.unref();
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

type ToolCaller = (
  tool: CatalogTool,
  args: Record<string, unknown>,
  mcpReq: ServerContext['mcpReq'],
) => Promise<ToolCallResult>;

/** How the hub introduces itself to AI apps (shown in their connector lists). */
function serverInfo(version: string, publicUrl: string) {
  return {
    name: BRAND.slug,
    title: BRAND.name,
    version,
    description: 'One hub for all your services and accounts.',
    websiteUrl: publicUrl,
    icons: [
      { src: `${publicUrl}/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
      { src: `${publicUrl}/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
    ],
  };
}

interface ServerIdentity {
  version: string;
  publicUrl: string;
  /** How often a long call reports progress to a client that asked; 0 never. */
  progressIntervalMs?: number;
}

/** Default for {@link ServerIdentity.progressIntervalMs}: well under the usual 60 s client timeout. */
export const PROGRESS_INTERVAL_MS = 10_000;

/** One MCP server for one request: the given tools, each answered by `call`. */
function buildServer(
  identity: ServerIdentity,
  view: { instructions: string; tools: CatalogTool[] },
  call: ToolCaller,
): McpServer {
  const server = new McpServer(serverInfo(identity.version, identity.publicUrl), {
    instructions: view.instructions,
  });
  for (const tool of view.tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: inputValidator(tool.inputSchema),
        annotations: tool.annotations,
      },
      async (args, ctx) =>
        toMcpResult(
          await withProgress(ctx.mcpReq, identity.progressIntervalMs ?? PROGRESS_INTERVAL_MS, () =>
            call(tool, args ?? {}, ctx.mcpReq),
          ),
        ),
    );
  }
  return server;
}

const handlerOptions = (logger: Logger) => ({
  legacy: 'stateless' as const,
  onerror: (error: unknown) => logger.debug({ err: error }, 'mcp request error'),
});

/**
 * The MCP endpoint. A fresh MCP server is built per HTTP request from the caller's workspace
 * catalog, so the protocol layer is stateless: any instance can serve any request, deploys do not
 * break sessions, and newly connected accounts appear on the next `tools/list`.
 *
 * Serves the current protocol revision (2026-07-28) and falls back to stateless serving for
 * 2025-era clients (today's Claude and ChatGPT).
 *
 * Building the catalog is most of the cost of a request, so a POST that only carries notifications
 * (`notifications/initialized` after every 2025-era `initialize`, `notifications/cancelled`) or
 * `ping` is answered by a server without one: nothing in those messages reads it.
 */
export function createHubMcpHandler(deps: {
  hub: Hub;
  logger: Logger;
  version: string;
  publicUrl: string;
  progressIntervalMs?: number;
}): McpHttpHandler {
  const full = createMcpHandler(async ({ authInfo }) => {
    const principal = principalFromAuthInfo(authInfo);
    const catalog = await deps.hub.getCatalog(principal);
    const view = { instructions: catalog.instructions, tools: catalog.listed };
    return buildServer(deps, view, (tool, args, mcpReq) => {
      const aiSubject = aiSubjectFromMeta(mcpReq._meta as Record<string, unknown> | undefined);
      const caller = aiSubject ? { ...principal, aiSubject } : principal;
      return deps.hub.callTool(caller, catalog, tool.name, args, {
        signal: mcpReq.signal,
        interaction: interactionOf(mcpReq),
      });
    });
  }, handlerOptions(deps.logger));
  const bare = createMcpHandler(() => {
    return buildServer(deps, { instructions: '', tools: [] }, () => {
      throw new Error('A server without a catalog has no tools');
    });
  }, handlerOptions(deps.logger));
  return {
    ...full,
    async fetch(request, options) {
      const parsed = await jsonBody(request);
      if (parsed !== undefined && !needsCatalog(parsed.body)) {
        return bare.fetch(request, { ...options, parsedBody: parsed.body });
      }
      return full.fetch(request, { ...options, ...(parsed ? { parsedBody: parsed.body } : {}) });
    },
    async close() {
      await Promise.all([full.close(), bare.close()]);
    },
  };
}

/** The JSON body of a POST; undefined for other methods and bodies that do not parse (the SDK answers those). */
async function jsonBody(request: Request): Promise<{ body: unknown } | undefined> {
  if (request.method !== 'POST') return undefined;
  try {
    return { body: await request.clone().json() };
  } catch {
    return undefined;
  }
}

/** Methods answered without reading the catalog. */
const CATALOG_FREE = new Set(['ping']);

/** Whether a JSON-RPC message (or batch) has a request that reads the catalog. */
export function needsCatalog(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0) return true;
  return messages.some((message) => {
    if (typeof message !== 'object' || message === null) return true;
    const { id, method } = message as { id?: unknown; method?: unknown };
    if (typeof method !== 'string') return true; // a response or something malformed: the full path judges it
    if (id === undefined) return false; // a notification
    return !CATALOG_FREE.has(method);
  });
}

/**
 * The MCP endpoint for an app that has not signed in yet (see `hub/visitor.ts`). The route lets
 * only visitor-callable tool calls through; the rest get a 401 that starts the app's sign-in.
 */
export function createVisitorMcpHandler(deps: {
  admin: WorkspaceAdmin;
  setup: ConnectorDefinition;
  logger: Logger;
  version: string;
  publicUrl: string;
}): McpHttpHandler {
  const view = buildVisitorCatalog(deps.setup);
  return createMcpHandler(
    async () => buildServer(deps, view, (tool, args) => callVisitorTool(deps.admin, tool.name, args)),
    handlerOptions(deps.logger),
  );
}
