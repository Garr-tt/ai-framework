import { z } from "zod";
import { LocalCodeGraphBackend } from "../backends/local-code-graph.js";
import type { RagEngine } from "../core/rag-engine.js";
import type { AccessControlManager } from "../governance/access-control.js";
import type { AuditLogger } from "../governance/audit-log.js";
import { McpServerBuilder } from "./builder.js";

export interface RagMcpServerOptions {
  name?: string;
  version?: string;
  allowWrites?: boolean;
  maxOutputChars?: number;
  cacheTtlMs?: number;
  accessControl?: AccessControlManager;
  auditLogger?: AuditLogger;
}

/**
 * Turns any configured RagEngine into a ready-to-run MCP server exposing
 * retrieval, optional ingestion, index statistics, and code-graph exploration,
 * with optional RBAC enforcement and audit logging.
 */
export function createRagMcpServer(
  engine: RagEngine,
  options: RagMcpServerOptions = {},
): McpServerBuilder {
  const accessControl = options.accessControl ?? engine.accessControl;
  const auditLogger = options.auditLogger ?? engine.auditLogger;

  const builder = new McpServerBuilder({
    name: options.name ?? "ai-framework",
    version: options.version ?? "0.1.0",
    instructions:
      "Query indexed documents and code graphs via rag_query (and code_graph_explore when enabled). Cite returned source paths in answers.",
    defaultMaxOutputChars:
      options.maxOutputChars ??
      (process.env.AI_FRAMEWORK_MCP_MAX_OUTPUT_CHARS
        ? Number(process.env.AI_FRAMEWORK_MCP_MAX_OUTPUT_CHARS)
        : 16_000),
    defaultCacheTtlMs:
      options.cacheTtlMs ??
      (process.env.AI_FRAMEWORK_MCP_CACHE_TTL_MS
        ? Number(process.env.AI_FRAMEWORK_MCP_CACHE_TTL_MS)
        : 30_000),
  });

  builder.tool({
    name: "rag_query",
    title: "Query RAG Index",
    description:
      "Retrieve the most relevant chunks from the configured RAG storage backend using hybrid vector, lexical, or graph search.",
    inputSchema: {
      query: z.string().min(1).describe("Natural language question or keywords"),
      topK: z.number().int().min(1).max(25).optional().describe("Maximum results to return (default 5)"),
      minScore: z.number().min(0).max(1).optional().describe("Minimum relevance score threshold"),
      apiKey: z.string().optional().describe("Optional API key when access control is enabled"),
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    cacheable: true,
    handler: async ({ query, topK, minScore, apiKey }) => {
      const start = Date.now();
      const principal = accessControl?.enabled
        ? accessControl.authorize(accessControl.authenticate({ apiKey }), {
            action: "read",
            collection: engine.collection,
            backend: engine.backend.id,
            resource: "mcp:rag_query",
          })
        : undefined;

      const results = await engine.query(
        { text: query, topK: topK ?? 5, minScore },
        { principal },
      );

      auditLogger?.record({
        eventType: "mcp.call",
        actorId: principal?.id ?? "local-user",
        backend: engine.backend.id,
        collection: engine.collection,
        status: "ok",
        durationMs: Date.now() - start,
        details: { tool: "rag_query", resultCount: results.length },
      });

      if (results.length === 0) {
        return {
          text: `No indexed chunks matched "${query}". Verify that documents have been ingested or broaden the query.`,
          structured: { query, count: 0, results: [] },
          recoverable: true,
        };
      }

      const formatted = results
        .map(
          (r, i) =>
            `[${i + 1}] ${r.source} (score: ${r.score.toFixed(3)})\n${r.content}`,
        )
        .join("\n\n---\n\n");

      return {
        text: formatted,
        structured: {
          query,
          count: results.length,
          results: results.map((r) => ({
            id: r.id,
            source: r.source,
            score: Number(r.score.toFixed(4)),
            preview: r.content.slice(0, 200),
          })),
        },
      };
    },
  });

  builder.tool({
    name: "rag_stats",
    title: "RAG Index Statistics",
    description: "Return document count, chunk count, backend type, and storage location.",
    inputSchema: {
      apiKey: z.string().optional().describe("Optional API key when access control is enabled"),
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    cacheable: true,
    cacheTtlMs: 5_000,
    handler: async ({ apiKey }) => {
      const principal = accessControl?.enabled
        ? accessControl.authorize(accessControl.authenticate({ apiKey }), {
            action: "read",
            collection: engine.collection,
            backend: engine.backend.id,
            resource: "mcp:rag_stats",
          })
        : undefined;
      const stats = await engine.stats({ principal });
      return {
        text: JSON.stringify(stats, null, 2),
        structured: stats as unknown as Record<string, unknown>,
      };
    },
  });

  if (options.allowWrites !== false && engine.backend.capabilities.writable) {
    builder.tool({
      name: "rag_ingest_text",
      title: "Ingest Text Document",
      description: "Chunk, embed, and index a text, markdown, or code document into the RAG backend.",
      inputSchema: {
        source: z.string().min(1).describe("Logical source path or document identifier"),
        content: z.string().min(1).describe("Document content to index"),
        kind: z.enum(["markdown", "code", "text", "json"]).optional().describe("Content kind"),
        apiKey: z.string().optional().describe("Optional API key when access control is enabled"),
      },
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      cacheable: false,
      handler: async ({ source, content, kind, apiKey }) => {
        const start = Date.now();
        const principal = accessControl?.enabled
          ? accessControl.authorize(accessControl.authenticate({ apiKey }), {
              action: "write",
              collection: engine.collection,
              backend: engine.backend.id,
              resource: "mcp:rag_ingest_text",
            })
          : undefined;
        const summary = await engine.ingestText(source, content, kind ?? "text", {}, { principal });
        builder.invalidateCache("rag_query:");
        builder.invalidateCache("rag_stats:");
        auditLogger?.record({
          eventType: "mcp.call",
          actorId: principal?.id ?? "local-user",
          backend: engine.backend.id,
          collection: engine.collection,
          status: "ok",
          durationMs: Date.now() - start,
          details: { tool: "rag_ingest_text", source, chunks: summary.chunks },
        });
        return {
          text: `Indexed "${source}": ${summary.chunks} chunk(s) upserted.`,
          structured: summary as unknown as Record<string, unknown>,
        };
      },
    });
  }

  if (engine.backend instanceof LocalCodeGraphBackend) {
    const graphBackend = engine.backend;
    builder.tool({
      name: "code_graph_explore",
      title: "Explore Local Code Graph",
      description:
        "Inspect symbols, call paths, dependents, and relevant source chunks from the local SQLite code graph.",
      inputSchema: {
        query: z.string().min(1).describe("Question about symbols, call flow, or dependencies"),
        symbols: z.array(z.string()).optional().describe("Specific symbol names to trace"),
        topK: z.number().int().min(1).max(20).optional().describe("Maximum code chunks to return"),
        apiKey: z.string().optional().describe("Optional API key when access control is enabled"),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      cacheable: true,
      handler: async ({ query, symbols, topK, apiKey }) => {
        if (accessControl?.enabled) {
          accessControl.authorize(accessControl.authenticate({ apiKey }), {
            action: "read",
            collection: engine.collection,
            backend: engine.backend.id,
            resource: "mcp:code_graph_explore",
          });
        }
        await engine.initialize();
        const exploration = await graphBackend.explore(query, symbols, topK ?? 5);
        const lines: string[] = [];
        if (exploration.matchedSymbols.length > 0) {
          lines.push(
            "Matched symbols: " +
              exploration.matchedSymbols
                .map((s) => `${s.name} (${s.kind} @ ${s.source}:${s.line})`)
                .join(", "),
          );
        }
        if (exploration.callPaths.length > 0) {
          lines.push(
            "Call paths: " +
              exploration.callPaths
                .slice(0, 12)
                .map((p) => `${p.caller} -> ${p.callee}`)
                .join("; "),
          );
        }
        if (exploration.dependents.length > 0) {
          lines.push(
            "Dependents: " +
              exploration.dependents
                .slice(0, 12)
                .map((d) => `${d.dependent} --${d.kind}--> ${d.target}`)
                .join("; "),
          );
        }
        for (const chunk of exploration.chunks) {
          lines.push(`\n--- ${chunk.source} (score: ${chunk.score.toFixed(3)}) ---\n${chunk.content}`);
        }
        return {
          text: lines.join("\n") || "No matching symbols or code chunks found.",
          structured: {
            matchedSymbolCount: exploration.matchedSymbols.length,
            callPathCount: exploration.callPaths.length,
            dependentCount: exploration.dependents.length,
            chunkCount: exploration.chunks.length,
          },
        };
      },
    });
  }

  builder.resource(
    "rag-stats",
    "rag://stats",
    { description: "Current index statistics for this RAG backend", mimeType: "application/json" },
    async () => JSON.stringify(await engine.stats(), null, 2),
  );

  builder.prompt(
    "rag-grounded-answer",
    "Generate a grounded answer template using retrieved RAG sources.",
    { question: z.string().describe("User question to answer using indexed sources") },
    ({ question }) =>
      `Use the rag_query tool to search indexed sources for the question below, then answer concisely with inline source citations.\n\nQuestion: ${question}`,
  );

  return builder;
}
