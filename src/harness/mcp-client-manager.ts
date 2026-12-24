import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  assertEgressAllowed,
  type DataControlPolicy,
  type ToolDefinition,
  type ToolParameterSchema,
} from "../core/types.js";

export type McpServerConfig =
  | {
      name: string;
      transport: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      timeoutMs?: number;
    }
  | {
      name: string;
      transport: "http";
      url: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    };

export interface ConnectedMcpServer {
  name: string;
  client: Client;
  tools: ToolDefinition[];
}

/**
 * Manages connections to external MCP servers (stdio or Streamable HTTP),
 * discovers their tools, and wraps each remote tool as a standard ToolDefinition
 * usable by AgentHarness.
 */
export class McpClientManager {
  private readonly servers = new Map<string, ConnectedMcpServer>();
  private readonly dataControl?: DataControlPolicy;

  constructor(options?: { dataControl?: DataControlPolicy }) {
    this.dataControl = options?.dataControl;
  }

  async connect(config: McpServerConfig): Promise<ConnectedMcpServer> {
    if (this.servers.has(config.name)) {
      return this.servers.get(config.name)!;
    }

    const client = new Client(
      { name: "ai-framework-harness", version: "0.1.0" },
      { capabilities: {} },
    );

    if (config.transport === "stdio") {
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        env: config.env,
      });
      await client.connect(transport);
    } else {
      assertEgressAllowed(this.dataControl, config.url, `MCP HTTP server "${config.name}"`);
      const transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: config.headers ? { headers: config.headers } : undefined,
      });
      await client.connect(transport);
    }

    const listed = await client.listTools();
    const timeoutMs = config.timeoutMs ?? 30_000;

    const tools: ToolDefinition[] = listed.tools.map((tool) => ({
      name: `${config.name}__${tool.name}`,
      description: tool.description ?? `MCP tool ${tool.name} on ${config.name}`,
      parameters: normalizeSchema(tool.inputSchema),
      execute: async (args) => {
        const result = await withTimeout(
          client.callTool({ name: tool.name, arguments: args }),
          timeoutMs,
          `MCP tool "${config.name}__${tool.name}" timed out after ${timeoutMs}ms`,
        );
        return result;
      },
    }));

    const connected: ConnectedMcpServer = { name: config.name, client, tools };
    this.servers.set(config.name, connected);
    return connected;
  }

  getTools(): ToolDefinition[] {
    const all: ToolDefinition[] = [];
    for (const s of this.servers.values()) {
      all.push(...s.tools);
    }
    return all;
  }

  listConnectedServers(): string[] {
    return Array.from(this.servers.keys());
  }

  async closeAll(): Promise<void> {
    const closers = Array.from(this.servers.values()).map((s) =>
      s.client.close().catch(() => undefined),
    );
    await Promise.all(closers);
    this.servers.clear();
  }
}

function normalizeSchema(schema: unknown): ToolParameterSchema {
  if (typeof schema === "object" && schema !== null) {
    const s = schema as Record<string, unknown>;
    return {
      type: "object",
      properties:
        typeof s.properties === "object" && s.properties !== null
          ? (s.properties as Record<string, unknown>)
          : {},
      required: Array.isArray(s.required) ? (s.required as string[]) : undefined,
    };
  }
  return { type: "object", properties: {} };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
