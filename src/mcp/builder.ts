import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { z } from "zod";

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpBuilderOptions {
  name: string;
  version: string;
  instructions?: string;
  /** Default character budget for text tool outputs. Default: 16000. */
  defaultMaxOutputChars?: number;
  /** Default cache TTL in milliseconds for cacheable read-only tools. Default: 30000. */
  defaultCacheTtlMs?: number;
  /** Maximum cached tool responses kept in LRU memory. Default: 200. */
  maxCacheEntries?: number;
}

export interface RegisterToolConfig<TShape extends z.ZodRawShape> {
  name: string;
  title?: string;
  description: string;
  inputSchema: TShape;
  annotations?: McpToolAnnotations;
  /** Cache responses for identical inputs (recommended for read-only idempotent tools). */
  cacheable?: boolean;
  cacheTtlMs?: number;
  /** Coalesce concurrent identical calls into one execution. Default: true for cacheable tools. */
  coalesceInFlight?: boolean;
  maxOutputChars?: number;
  handler: (
    args: z.infer<z.ZodObject<TShape>>,
  ) => Promise<{
    text: string;
    structured?: Record<string, unknown>;
    recoverable?: boolean;
  }>;
}

interface CacheEntry {
  value: {
    content: Array<{ type: "text"; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  expiresAt: number;
}

export interface McpBuilderMetrics {
  totalCalls: number;
  cacheHits: number;
  coalescedCalls: number;
  errors: number;
}

type ServerBinder = (target: McpServer) => void;

/**
 * Fluent, strongly-typed MCP server builder on @modelcontextprotocol/sdk.
 *
 * Includes built-in optimizations:
 * - LRU + TTL response caching for idempotent read-only tools
 * - In-flight request coalescing for concurrent identical calls
 * - Adaptive output budgeting with continuation notices
 * - Structured error classification (recoverable guidance vs protocol isError)
 * - Lazy initialization hooks so MCP initialize / tools/list stay fast
 * - First-class stdio and multi-client stateful Streamable HTTP transport runners
 */
export class McpServerBuilder {
  readonly server: McpServer;
  private readonly serverInfo: { name: string; version: string };
  private readonly instructions?: string;
  private readonly defaultMaxOutputChars: number;
  private readonly defaultCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CacheEntry["value"]>>();
  private readonly binders: ServerBinder[] = [];
  private readonly metrics: McpBuilderMetrics = {
    totalCalls: 0,
    cacheHits: 0,
    coalescedCalls: 0,
    errors: 0,
  };

  constructor(options: McpBuilderOptions) {
    this.serverInfo = { name: options.name, version: options.version };
    this.instructions = options.instructions;
    this.server = this.createServerInstance();
    this.defaultMaxOutputChars = options.defaultMaxOutputChars ?? 16_000;
    this.defaultCacheTtlMs = options.defaultCacheTtlMs ?? 30_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 200;
  }

  private createServerInstance(): McpServer {
    return new McpServer(
      this.serverInfo,
      this.instructions ? { instructions: this.instructions } : undefined,
    );
  }

  private createBoundServer(): McpServer {
    const s = this.createServerInstance();
    for (const bind of this.binders) {
      bind(s);
    }
    return s;
  }

  tool<TShape extends z.ZodRawShape>(config: RegisterToolConfig<TShape>): this {
    const cacheable =
      config.cacheable ??
      Boolean(config.annotations?.readOnlyHint && config.annotations?.idempotentHint);
    const coalesce = config.coalesceInFlight ?? cacheable;
    const ttlMs = config.cacheTtlMs ?? this.defaultCacheTtlMs;
    const maxChars = config.maxOutputChars ?? this.defaultMaxOutputChars;

    const executeTool = async (args: Record<string, unknown>): Promise<CacheEntry["value"]> => {
      this.metrics.totalCalls++;
      const cacheKey = `${config.name}:${stableStringify(args)}`;

      if (cacheable) {
        const hit = this.getCached(cacheKey);
        if (hit) {
          this.metrics.cacheHits++;
          return hit;
        }
      }

      if (coalesce && this.inFlight.has(cacheKey)) {
        this.metrics.coalescedCalls++;
        return this.inFlight.get(cacheKey)!;
      }

      const work = (async (): Promise<CacheEntry["value"]> => {
        try {
          const raw = await config.handler(args as z.infer<z.ZodObject<TShape>>);
          const budgetedText = applyOutputBudget(raw.text, maxChars);
          const payload: CacheEntry["value"] = {
            content: [{ type: "text", text: budgetedText }],
            ...(raw.structured ? { structuredContent: raw.structured } : {}),
          };
          if (cacheable && !raw.recoverable) {
            this.setCached(cacheKey, payload, ttlMs);
          }
          return payload;
        } catch (err) {
          this.metrics.errors++;
          const message = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: "text", text: `Error in ${config.name}: ${message}` }],
            isError: true,
          };
        } finally {
          this.inFlight.delete(cacheKey);
        }
      })();

      if (coalesce) {
        this.inFlight.set(cacheKey, work);
      }
      return work;
    };

    const bind: ServerBinder = (target) => {
      target.registerTool(
        config.name,
        {
          title: config.title,
          description: config.description,
          inputSchema: config.inputSchema,
          annotations: config.annotations,
        },
        executeTool as never,
      );
    };

    this.binders.push(bind);
    bind(this.server);
    return this;
  }

  resource(
    name: string,
    uri: string,
    metadata: { description?: string; mimeType?: string },
    reader: () => Promise<string>,
  ): this {
    const bind: ServerBinder = (target) => {
      target.registerResource(
        name,
        uri,
        {
          description: metadata.description,
          mimeType: metadata.mimeType ?? "application/json",
        },
        async () => ({
          contents: [
            {
              uri,
              mimeType: metadata.mimeType ?? "application/json",
              text: await reader(),
            },
          ],
        }),
      );
    };
    this.binders.push(bind);
    bind(this.server);
    return this;
  }

  prompt<TShape extends z.ZodRawShape>(
    name: string,
    description: string,
    argsSchema: TShape,
    builder: (args: z.infer<z.ZodObject<TShape>>) => string,
  ): this {
    const bind: ServerBinder = (target) => {
      target.registerPrompt(
        name,
        { description, argsSchema },
        ((args: Record<string, unknown>) => ({
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: builder(args as z.infer<z.ZodObject<TShape>>),
              },
            },
          ],
        })) as never,
      );
    };
    this.binders.push(bind);
    bind(this.server);
    return this;
  }

  invalidateCache(prefix?: string): void {
    if (!prefix) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  getMetrics(): McpBuilderMetrics {
    return { ...this.metrics };
  }

  async startStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }

  /**
   * Starts a multi-client Streamable HTTP MCP server.
   * Each client session gets its own McpServer + StreamableHTTPServerTransport
   * keyed by the "mcp-session-id" header while sharing the builder's cache and metrics.
   */
  async startHttp(options: { port?: number; host?: string; path?: string } = {}): Promise<{
    url: string;
    activeSessions: () => number;
    close: () => Promise<void>;
  }> {
    const port = options.port ?? 3333;
    const host = options.host ?? "127.0.0.1";
    const endpointPath = options.path ?? "/mcp";

    const sessions = new Map<
      string,
      { server: McpServer; transport: StreamableHTTPServerTransport }
    >();

    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const reqUrl = req.url ?? "";
        if (!reqUrl.startsWith(endpointPath)) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }

        const headerSid = req.headers["mcp-session-id"];
        const sessionId = Array.isArray(headerSid) ? headerSid[0] : headerSid;

        if (sessionId) {
          const existing = sessions.get(sessionId);
          if (!existing) {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32001, message: "Session not found" },
                id: null,
              }),
            );
            return;
          }
          await existing.transport.handleRequest(req, res);
          if (req.method === "DELETE") {
            sessions.delete(sessionId);
            await existing.transport.close().catch(() => undefined);
          }
          return;
        }

        if (req.method === "POST") {
          const sessionServer = this.createBoundServer();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              sessions.set(sid, { server: sessionServer, transport });
            },
          });
          transport.onclose = () => {
            if (transport.sessionId) {
              sessions.delete(transport.sessionId);
            }
          };
          await sessionServer.connect(transport);
          await transport.handleRequest(req, res);
          return;
        }

        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Missing mcp-session-id header" },
            id: null,
          }),
        );
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
              id: null,
            }),
          );
        }
      }
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(port, host, () => resolve());
    });

    const address = httpServer.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    return {
      url: `http://${host}:${actualPort}${endpointPath}`,
      activeSessions: () => sessions.size,
      close: async () => {
        const closers = Array.from(sessions.values()).map((s) =>
          s.transport.close().catch(() => undefined),
        );
        await Promise.all(closers);
        sessions.clear();
        await new Promise<void>((resolve, reject) =>
          httpServer.close((err) => (err ? reject(err) : resolve())),
        );
      },
    };
  }

  private getCached(key: string): CacheEntry["value"] | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  private setCached(key: string, value: CacheEntry["value"], ttlMs: number): void {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
}

export function applyOutputBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const notice = `\n\n[Output truncated at ${maxChars} chars of ${text.length} total. Narrow your query or lower topK for full details.]`;
  return text.slice(0, Math.max(0, maxChars - notice.length)) + notice;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
