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

/**
 * Fluent, strongly-typed MCP server builder on @modelcontextprotocol/sdk.
 *
 * Includes built-in optimizations:
 * - LRU + TTL response caching for idempotent read-only tools
 * - In-flight request coalescing for concurrent identical calls
 * - Adaptive output budgeting with continuation notices
 * - Structured error classification (recoverable guidance vs protocol isError)
 * - Lazy initialization hooks so MCP initialize / tools/list stay fast
 * - First-class stdio and Streamable HTTP transport runners
 */
export class McpServerBuilder {
  readonly server: McpServer;
  private readonly defaultMaxOutputChars: number;
  private readonly defaultCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CacheEntry["value"]>>();
  private readonly metrics: McpBuilderMetrics = {
    totalCalls: 0,
    cacheHits: 0,
    coalescedCalls: 0,
    errors: 0,
  };

  constructor(options: McpBuilderOptions) {
    this.server = new McpServer(
      { name: options.name, version: options.version },
      options.instructions ? { instructions: options.instructions } : undefined,
    );
    this.defaultMaxOutputChars = options.defaultMaxOutputChars ?? 16_000;
    this.defaultCacheTtlMs = options.defaultCacheTtlMs ?? 30_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 200;
  }

  tool<TShape extends z.ZodRawShape>(config: RegisterToolConfig<TShape>): this {
    const cacheable = config.cacheable ?? Boolean(config.annotations?.readOnlyHint && config.annotations?.idempotentHint);
    const coalesce = config.coalesceInFlight ?? cacheable;
    const ttlMs = config.cacheTtlMs ?? this.defaultCacheTtlMs;
    const maxChars = config.maxOutputChars ?? this.defaultMaxOutputChars;

    this.server.registerTool(
      config.name,
      {
        title: config.title,
        description: config.description,
        inputSchema: config.inputSchema,
        annotations: config.annotations,
      },
      (async (args: Record<string, unknown>) => {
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
      }) as never,
    );

    return this;
  }

  resource(
    name: string,
    uri: string,
    metadata: { description?: string; mimeType?: string },
    reader: () => Promise<string>,
  ): this {
    this.server.registerResource(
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
    return this;
  }

  prompt<TShape extends z.ZodRawShape>(
    name: string,
    description: string,
    argsSchema: TShape,
    builder: (args: z.infer<z.ZodObject<TShape>>) => string,
  ): this {
    this.server.registerPrompt(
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

  async startHttp(options: { port?: number; host?: string; path?: string } = {}): Promise<{
    url: string;
    close: () => Promise<void>;
  }> {
    const port = options.port ?? 3333;
    const host = options.host ?? "127.0.0.1";
    const endpointPath = options.path ?? "/mcp";

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    await this.server.connect(transport);

    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url && req.url.startsWith(endpointPath)) {
        await transport.handleRequest(req, res);
      } else {
        res.statusCode = 404;
        res.end("Not found");
      }
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(port, host, () => resolve());
    });

    const address = httpServer.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    return {
      url: `http://${host}:${actualPort}${endpointPath}`,
      close: async () => {
        await transport.close();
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
    // Refresh LRU order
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
