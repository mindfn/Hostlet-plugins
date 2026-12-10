import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  createMcpToolName,
  limitMcpContent,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type LlmContent,
  type McpTransport,
  type Tool as McpTool,
} from '@earendil-works/pi-mcp';
import type { McpServer } from 'hostlet/sdk';

const MAX_TOOL_OUTPUT_BYTES = 100 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export interface ConnectedMcpToolMeta {
  toolName: string;
  serverName: string;
  originalToolName: string;
  external: boolean;
}

export interface ConnectedMcpToolbox {
  tools: AgentTool<any>[];
  metaByToolName: Map<string, ConnectedMcpToolMeta>;
  close(): Promise<void>;
}

export interface ConnectMcpOptions {
  servers: McpServer[];
  cwd: string;
  log?: (message: string) => void;
  /** Optional factory override for offline tests. */
  connectServer?: (server: McpServer) => Promise<McpClientHandle>;
}

export interface McpClientHandle {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<{
    content: unknown[];
    structuredContent?: unknown;
    isError?: boolean;
  }>;
  close(): Promise<void>;
}

function createTransport(server: McpServer, cwd: string): McpTransport {
  if (server.url) {
    return new StreamableHttpTransport({
      url: server.url,
      ...(server.headers ? { headers: server.headers } : {}),
    });
  }
  if (server.command) {
    return new StdioTransport({
      command: server.command,
      ...(server.args ? { args: server.args } : {}),
      cwd,
      ...(server.env ? { env: server.env } : {}),
      inheritEnv: true,
    });
  }
  throw new Error(`MCP 服务 ${server.name} 缺少 url 或 command`);
}

async function defaultConnectServer(server: McpServer, cwd: string, log?: (msg: string) => void): Promise<McpClientHandle> {
  const transport = createTransport(server, cwd);
  const client = new McpClient({
    name: 'hostlet-adapter-pi',
    version: '0.1.0',
    connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  });
  client.onError((error) => {
    log?.(`MCP ${server.name} 传输错误：${error.message}`);
  });
  await client.connect(transport);
  return {
    listTools: () => client.listTools(),
    callTool: async (name, args, options) => {
      const result = await client.callTool(name, args, options);
      return {
        content: result.content ?? [],
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
      };
    },
    close: () => client.close(),
  };
}

function clampTextBlocks(content: LlmContent[], maxBytes: number): (TextContent | ImageContent)[] {
  const out: (TextContent | ImageContent)[] = [];
  let usedBytes = 0;
  for (const block of content) {
    if (block.type === 'image') {
      out.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      continue;
    }
    const text = block.text;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (usedBytes + bytes <= maxBytes) {
      out.push({ type: 'text', text });
      usedBytes += bytes;
      continue;
    }
    const remaining = Math.max(0, maxBytes - usedBytes);
    if (remaining > 0) {
      const head = Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8');
      out.push({ type: 'text', text: `${head}\n\n[工具输出超过 ${Math.round(maxBytes / 1024)}KB，已截断]` });
      usedBytes = maxBytes;
    } else {
      out.push({ type: 'text', text: `[工具输出超过 ${Math.round(maxBytes / 1024)}KB，其余内容已截断]` });
    }
    break;
  }
  return out;
}

function normalizeParametersSchema(raw: unknown): object {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const normalized = normalizeMcpInputSchema(raw as Record<string, unknown>);
    if (normalized && typeof normalized === 'object' && !Array.isArray(normalized)) {
      return normalized;
    }
  }
  return { type: 'object', properties: {} };
}

function pickExposedName(
  serverName: string,
  toolName: string,
  usedNames: Set<string>,
  external: boolean,
): string {
  // Keep host platform tool names readable when unambiguous; namespace collisions or external tools.
  const preferred = !external && !usedNames.has(toolName) ? toolName : createMcpToolName(serverName, toolName);
  let candidate = preferred;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${preferred}_${suffix++}`;
  }
  usedNames.add(candidate);
  return candidate;
}

/**
 * Connects all `StartInput.mcpServers` (platform + external) via `@earendil-works/pi-mcp`
 * and exposes them as `pi-agent-core` `AgentTool` instances. No built-in local file or shell
 * tools are registered in v1.
 */
export async function connectMcpToolbox(options: ConnectMcpOptions): Promise<ConnectedMcpToolbox> {
  const clients: McpClientHandle[] = [];
  const tools: AgentTool<any>[] = [];
  const metaByToolName = new Map<string, ConnectedMcpToolMeta>();
  const usedNames = new Set<string>();

  const closeAll = async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    clients.length = 0;
  };

  try {
    for (const server of options.servers) {
      let client: McpClientHandle;
      try {
        client = options.connectServer
          ? await options.connectServer(server)
          : await defaultConnectServer(server, options.cwd, options.log);
      } catch (error) {
        // An unavailable external MCP server should not prevent platform tools from starting;
        // a broken host platform MCP server fails fast.
        if (server.external) {
          options.log?.(`外部 MCP ${server.name} 连接失败，已跳过：${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        throw error;
      }
      clients.push(client);

      const listed = await client.listTools();
      for (const mcpTool of listed) {
        const exposedName = pickExposedName(server.name, mcpTool.name, usedNames, Boolean(server.external));
        const meta: ConnectedMcpToolMeta = {
          toolName: exposedName,
          serverName: server.name,
          originalToolName: mcpTool.name,
          external: Boolean(server.external),
        };
        metaByToolName.set(exposedName, meta);

        tools.push({
          name: exposedName,
          label: `${server.name}/${mcpTool.name}`,
          description: mcpTool.description ?? `MCP 工具 ${server.name}/${mcpTool.name}`,
          parameters: normalizeParametersSchema(mcpTool.inputSchema),
          async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
            const args = params && typeof params === 'object' && !Array.isArray(params)
              ? (params as Record<string, unknown>)
              : {};
            const callResult = await client.callTool(mcpTool.name, args, signal ? { signal } : undefined);
            const rawContent = await toMcpModelContent(server.name, {
              content: callResult.content as never,
              ...(callResult.structuredContent !== undefined ? { structuredContent: callResult.structuredContent as never } : {}),
            });
            const limited = await limitMcpContent(rawContent);
            const content = clampTextBlocks(limited.content, MAX_TOOL_OUTPUT_BYTES);
            return {
              content: content.length > 0 ? content : [{ type: 'text', text: '' }],
              details: { server: server.name, tool: mcpTool.name },
              ...(callResult.isError ? { isError: true } : {}),
            };
          },
        });
      }
    }
  } catch (error) {
    await closeAll();
    throw error;
  }

  return {
    tools,
    metaByToolName,
    close: closeAll,
  };
}
