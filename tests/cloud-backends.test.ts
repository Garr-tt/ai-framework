import { describe, expect, it } from "vitest";
import {
  AzureAiSearchBackend,
  AzurePgVectorBackend,
  SpannerCgBackend,
  UnsupportedOperationError,
  VercelBlobBackend,
  VercelPgVectorBackend,
  type EmbeddedChunk,
  type SqlExecutor,
} from "../src/index.js";

const sampleChunk: EmbeddedChunk = {
  id: "doc1#0",
  documentId: "doc1",
  source: "docs/readme.md",
  content: "AI Framework supports plug-and-play cloud storage backends.",
  kind: "markdown",
  index: 0,
  metadata: { env: "prod" },
  embedding: [0.1, 0.2, 0.3],
};

describe("Cloud & external storage backends (offline mock verification)", () => {
  it("SpannerCgBackend delegates to spannercg_explore and spannercg_list_repos via MCP", async () => {
    const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const backend = new SpannerCgBackend({
      repo: "my-org/payments",
      client: {
        async callTool(params) {
          calls.push(params);
          if (params.name === "spannercg_explore") {
            return {
              content: [{ type: "text", text: "processPayment() -> chargeCard() in src/payments.ts" }],
            };
          }
          return {
            content: [{ type: "text", text: "- my-org/payments (built 5m ago · typescript)" }],
          };
        },
        async close() {},
      },
    });

    await backend.initialize();
    const results = await backend.query({ text: "How does payment processing work?", symbols: ["processPayment"] });
    expect(results).toHaveLength(1);
    expect(results[0].content).toContain("chargeCard");
    expect(calls[0].name).toBe("spannercg_explore");

    const stats = await backend.stats();
    expect(stats.documentCount).toBe(1);
    expect(calls[1].name).toBe("spannercg_list_repos");

    await expect(backend.upsert([sampleChunk])).rejects.toThrow(UnsupportedOperationError);
    await expect(backend.delete({ all: true })).rejects.toThrow(UnsupportedOperationError);
    await backend.close();
  });

  it("VercelPgVectorBackend and AzurePgVectorBackend issue valid pgvector DDL, upsert, query, and delete SQL", async () => {
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const mockExec: SqlExecutor = {
      async query(text, params) {
        queries.push({ text, params });
        if (text.includes("SELECT id, document_id")) {
          return {
            rows: [
              {
                id: sampleChunk.id,
                document_id: sampleChunk.documentId,
                source: sampleChunk.source,
                content: sampleChunk.content,
                metadata: sampleChunk.metadata,
                score: 0.94,
              },
            ] as never,
            rowCount: 1,
          };
        }
        if (text.includes("COUNT(*)")) {
          return { rows: [{ chunk_count: "1", doc_count: "1" }] as never, rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      async end() {},
    };

    for (const backend of [
      new VercelPgVectorBackend({ dimensions: 3, executor: mockExec }),
      new AzurePgVectorBackend({ dimensions: 3, executor: mockExec }),
    ]) {
      await backend.initialize();
      await backend.upsert([sampleChunk]);
      const results = await backend.query({
        text: "plug-and-play",
        embedding: [0.1, 0.2, 0.3],
        filter: { env: "prod" },
      });
      expect(results).toHaveLength(1);
      expect(results[0].score).toBe(0.94);

      const stats = await backend.stats();
      expect(stats.chunkCount).toBe(1);

      const del = await backend.delete({ documentId: "doc1" });
      expect(del.deleted).toBe(1);
      await backend.close();
    }

    expect(queries.some((q) => q.text.includes("CREATE EXTENSION IF NOT EXISTS vector"))).toBe(true);
    expect(queries.some((q) => q.text.includes("embedding <=> $1::vector"))).toBe(true);
  });

  it("VercelBlobBackend persists, queries, and deletes chunks over HTTP", async () => {
    let storedBody = "";
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.includes("?prefix=")) {
        return new Response(JSON.stringify({ blobs: [] }), { status: 200 });
      }
      if (method === "PUT") {
        storedBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ url: "https://blob.vercel-storage.com/ai-framework/index.json" }), {
          status: 200,
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const backend = new VercelBlobBackend({
      token: "test-blob-token",
      fetchImpl: mockFetch,
    });
    await backend.initialize();
    await backend.upsert([sampleChunk]);
    expect(storedBody).toContain("plug-and-play");

    const results = await backend.query({ text: "plug-and-play", embedding: [0.1, 0.2, 0.3] });
    expect(results).toHaveLength(1);
    expect(results[0].source).toBe("docs/readme.md");

    const deleted = await backend.delete({ documentId: "doc1" });
    expect(deleted.deleted).toBe(1);
    await backend.close();
  });

  it("AzureAiSearchBackend creates index, upserts, runs hybrid search, and deletes", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({ url, method, body: init?.body ? String(init.body) : undefined });

      if (url.includes("/docs/search")) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: "ZG9jMSMw",
                documentId: "doc1",
                source: "docs/readme.md",
                content: sampleChunk.content,
                metadataJson: JSON.stringify(sampleChunk.metadata),
                "@search.score": 0.88,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/stats")) {
        return new Response(JSON.stringify({ documentCount: 1, storageSize: 4096 }), { status: 200 });
      }
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    };

    const backend = new AzureAiSearchBackend({
      endpoint: "https://demo.search.windows.net",
      apiKey: "test-azure-key",
      indexName: "ai-framework-test",
      dimensions: 3,
      fetchImpl: mockFetch,
    });

    await backend.initialize();
    await backend.upsert([sampleChunk]);
    const results = await backend.query({
      text: "cloud storage",
      embedding: [0.1, 0.2, 0.3],
      filter: { kind: "markdown" },
    });
    expect(results).toHaveLength(1);
    expect(results[0].score).toBe(0.88);

    const stats = await backend.stats();
    expect(stats.documentCount).toBe(1);

    const del = await backend.delete({ ids: ["doc1#0"] });
    expect(del.deleted).toBe(1);

    expect(requests.some((r) => r.method === "PUT" && r.url.includes("/indexes/ai-framework-test"))).toBe(true);
    expect(requests.some((r) => r.url.includes("/docs/search") && r.body?.includes("vectorQueries"))).toBe(true);
    await backend.close();
  });
});
