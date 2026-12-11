/**
 * Token estimates for budgets (tool list size, result size). Real tokenizers differ by model, so
 * this is a deliberately simple, slightly pessimistic approximation: ~3.5 characters per token for
 * ASCII (JSON, English) and ~2 per token for other scripts (Cyrillic needs more tokens per letter).
 * The live eval (`npm run eval:live`) reports exact counts from the model API for calibration.
 */
export function estimateTokens(value: unknown): number {
  return tokensOf(textSize(typeof value === 'string' ? value : (JSON.stringify(value) ?? '')));
}

/** Characters of a text by how many tokens they cost (see {@link estimateTokens}). */
interface TextSize {
  ascii: number;
  other: number;
}

function textSize(text: string): TextSize {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return { ascii, other };
}

const tokensOf = ({ ascii, other }: TextSize) => Math.ceil(ascii / 3.5 + other / 2);

/** Characters that fit into a token budget for mostly-ASCII text (inverse of the estimate). */
export function charsForTokens(tokens: number): number {
  return Math.floor(tokens * 3.5);
}

export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
  annotations?: unknown;
}

const toolSizes = new WeakMap<ListedTool, TextSize>();

/** What one tool adds to the serialized list, kept per tool object (tools are never changed). */
function toolSize(tool: ListedTool): TextSize {
  let size = toolSizes.get(tool);
  if (!size) {
    const { name, description, inputSchema } = tool;
    size = textSize(JSON.stringify({ name, description, inputSchema }));
    toolSizes.set(tool, size);
  }
  return size;
}

/**
 * Approximate tokens the tool list costs in the model context. Clients pass a tool to the model as
 * name + description + input schema (Anthropic `tools`, OpenAI `functions`); `title` and
 * `annotations` stay in the client UI, so they are not counted.
 *
 * Equals {@link estimateTokens} of the serialized list, but each tool is measured once: choosing a
 * listing asks about one growing list many times on every MCP request.
 */
export function toolListTokens(tools: readonly ListedTool[]): number {
  // `[`, `]` and a comma between tools.
  const total: TextSize = { ascii: 2 + Math.max(0, tools.length - 1), other: 0 };
  for (const tool of tools) {
    const size = toolSize(tool);
    total.ascii += size.ascii;
    total.other += size.other;
  }
  return tokensOf(total);
}
