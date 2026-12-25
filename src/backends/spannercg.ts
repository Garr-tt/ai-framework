import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  UnsupportedOperationError,
  type BackendCapabilities,
  type DeleteFilter,
  type EmbeddedChunk,
  type IndexStats,
  type QueryResult,
  type RetrievalQuery,
  type StorageBackend,
} from "../core/types.js";

export interface SpannerCgMcpClientLike {
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{
    content: Array<{ type: string; text?: string }>;
    isError?: boolean;
  }>;
  close(): Promise<void>;
}

export interface SpannerCgBackendOptions {
  /** Command used to launch SpannerCG MCP server. Default: "npx". */
  command?: string;
  /** Arguments for the SpannerCG MCP server. Default: ["-y", "@google-cloud/spannercg", "serve", "--mcp"]. */
  args?: string[];
  /** Optional default repository ID registered on the SpannerCG instance. */
  repo?: string;
  /** Optional project path passed to spannercg_explore. */
  projectPath?: string;
  /** Optional environment variables forwarded to the stdio child process. */
  env?: Record<string, string>;
  /** Injectable MCP client for deterministic offline testing. */
  client?: SpannerCgMcpClientLike;
}

/**
 * StorageBackend adapter for Google Cloud's open-source Spanner Code Graph (SpannerCG).
 *
 * Connects over stdio MCP (`spannercg serve --mcp`) and delegates retrieval to
 * `spannercg_explore` and repository listing to `spannercg_list_repos`.
 *
 * Note: SpannerCG indexes repositories through its platform CLI (`spannercg index` / `sync`),
 * not via MCP writes. Use `local-code-graph` when you want direct programmatic indexing
 * on local hardware without a Cloud Spanner or Spanner Omni instance.
 */
export class SpannerCgBackend implements StorageBackend {
  readonly id = "spannercg";
  readonly name = "Google Spanner Code Graph (SpannerCG via MCP)";
  readonly capabilities: BackendCapabilities = {
    vectorSearch: false,
    lexicalSearch: true,
    codeGraph: true,
    writable: false,
    localOnly: false,
  };

  private readonly command: string;
  private readonly args: string[];
  private readonly repo?: string;
  private readonly projectPath?: string;
  private readonly env?: Record<string, string>;
  private client: SpannerCgMcpClientLike | null;
  private ownsClient = false;

  constructor(options: SpannerCgBackendOptions = {}) {
    const rawCmd = options.command ?? process.env.SPANNERCG_COMMAND ?? "npx";
    this.command = process.platform === "win32" && rawCmd === "npx" ? "npx.cmd" : rawCmd;
    this.args =
      options.args ??
      (process.env.SPANNERCG_ARGS
        ? process.env.SPANNERCG_ARGS.split(",").map((s) => s.trim())
        : ["-y", "@google-cloud/spannercg", "serve", "--mcp"]);
    this.repo = options.repo ?? process.env.SPANNERCG_REPO;
    this.projectPath = options.projectPath;
    this.env = options.env;
    this.client = options.client ?? null;
  }

  async initialize(): Promise<void> {
    if (this.client) return;
    const transport = new StdioClientTransport({
      command: this.command,
      args: this.args,
      env: this.env,
    });
    const mcpClient = new Client(
      { name: "ai-framework-spannercg-adapter", version: "0.1.0" },
      { capabilities: {} },
    );
    await mcpClient.connect(transport);
    this.client = mcpClient as unknown as SpannerCgMcpClientLike;
    this.ownsClient = true;
  }

  async upsert(_chunks: EmbeddedChunk[]): Promise<{ upserted: number }> {
    throw new UnsupportedOperationError(
      "SpannerCG MCP is read-only. Index repositories with 'spannercg index' / 'spannercg sync', or switch to the 'local-code-graph' backend for local programmatic indexing.",
    );
  }

  async query(query: RetrievalQuery): Promise<QueryResult[]> {
    const client = this.requireClient();
    const combinedQuery =
      query.symbols && query.symbols.length > 0
        ? [query.text, ...query.symbols].filter(Boolean).join(" ").trim()
        : query.text;
    const args: Record<string, unknown> = {
      query: combinedQuery,
      maxFiles: query.topK ?? 5,
    };
    if (query.repo ?? this.repo) {
      args.repo = query.repo ?? this.repo;
    }
    if (this.projectPath) {
      args.projectPath = this.projectPath;
    }

    const res = await client.callTool({
      name: "spannercg_explore",
      arguments: args,
    });

    if (res.isError) {
      const msg = extractText(res.content);
      throw new Error(`spannercg_explore returned an error: ${msg}`);
    }

    const text = extractText(res.content);
    if (!text.trim()) return [];

    return [
      {
        id: `spannercg:${args.repo ?? "default"}:explore`,
        documentId: String(args.repo ?? "spannercg"),
        source: `spannercg://${args.repo ?? "default"}`,
        content: text,
        score: 1.0,
        metadata: {
          backend: "spannercg",
          tool: "spannercg_explore",
          repo: args.repo,
          symbols: query.symbols,
        },
      },
    ];
  }

  async listRepos(): Promise<string> {
    const client = this.requireClient();
    const res = await client.callTool({
      name: "spannercg_list_repos",
      arguments: {},
    });
    return extractText(res.content);
  }

  async delete(_filter: DeleteFilter): Promise<{ deleted: number }> {
    throw new UnsupportedOperationError(
      "SpannerCG MCP is read-only. Remove repositories with 'spannercg drop-repo'.",
    );
  }

  async stats(): Promise<IndexStats> {
    const reposText = await this.listRepos();
    const repoLines = reposText
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("- "));

    return {
      backend: this.id,
      documentCount: repoLines.length,
      chunkCount: repoLines.length,
      storageLocation: `mcp://${this.command} ${this.args.join(" ")}`,
      details: {
        reposSummary: reposText,
      },
    };
  }

  async close(): Promise<void> {
    if (this.client && this.ownsClient) {
      await this.client.close();
      this.client = null;
      this.ownsClient = false;
    }
  }

  private requireClient(): SpannerCgMcpClientLike {
    if (!this.client) {
      throw new Error("SpannerCgBackend is not initialized. Call initialize() first.");
    }
    return this.client;
  }
}

function extractText(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}
