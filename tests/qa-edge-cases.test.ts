import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AccessControlManager,
  AccessDeniedError,
  AgentHarness,
  AuditLogger,
  AzureAiSearchBackend,
  AzurePgVectorBackend,
  CostMeter,
  DataControlError,
  LocalCodeGraphBackend,
  LocalHashEmbedder,
  LocalVectorBackend,
  McpServerBuilder,
  MockModel,
  RagEngine,
  SpannerCgBackend,
  SystemReporter,
  VercelBlobBackend,
  VercelPgVectorBackend,
  chunkDocument,
  createTextDocument,
  ingestFile,
  ingestUrl,
} from "../src/index.js";

describe("Adversarial QA: Core edge cases", () => {
  it("handles empty and whitespace-only documents cleanly with 0 chunks", async () => {
    const engine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
    });
    const r1 = await engine.ingestText("empty.txt", "");
    const r2 = await engine.ingestText("spaces.txt", "   \n\t  ");
    expect(r1.chunks).toBe(0);
    expect(r2.chunks).toBe(0);

    const noMatch = await engine.query("anything");
    expect(noMatch).toEqual([]);
    await engine.close();
  });

  it("chunks large documents with overlap boundaries and monotonic indices", () => {
    const paragraphs = Array.from({ length: 40 }, (_, i) =>
      `Paragraph ${i}: Forward deployed engineering requires reliable indexing and retrieval across customer environments.`,
    ).join("\n\n");
    const doc = createTextDocument("large.txt", paragraphs, "text");
    const chunks = chunkDocument(doc, { maxChunkSize: 300, chunkOverlap: 60 });

    expect(chunks.length).toBeGreaterThan(5);
    for (let i = 0; i < chunks.length; i++) {
      expect(chunks[i].index).toBe(i);
      expect(chunks[i].content.length).toBeLessThanOrEqual(320);
    }
    // Verify overlap between consecutive chunks
    const tail = chunks[0].content.slice(-25);
    expect(chunks[1].content).toContain(tail.trim().split(" ").slice(-2).join(" "));
  });

  it("handles corrupt/malformed PDF files gracefully without crashing", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-pdf-"));
    try {
      const badPdf = path.join(tmp, "corrupt.pdf");
      writeFileSync(badPdf, "%PDF-1.4\n(Hello fallback text inside PDF) %%%CORRUPT_BINARY%%%");
      const doc = await ingestFile(badPdf, tmp);
      // Should either extract fallback text or return null, never throw
      if (doc) {
        expect(doc.kind).toBe("pdf");
        expect(doc.content.length).toBeGreaterThan(0);
      }

      const totallyBrokenPdf = path.join(tmp, "broken.pdf");
      writeFileSync(totallyBrokenPdf, Buffer.from([0x00, 0xff, 0x10, 0x20]));
      const doc2 = await ingestFile(totallyBrokenPdf, tmp);
      expect(doc2).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ingestUrl blocks when allowRemoteEgress is false and succeeds with mock fetch when allowed", async () => {
    await expect(
      ingestUrl("https://docs.example.com/guide", {
        dataControl: { allowRemoteEgress: false },
      }),
    ).rejects.toThrow(DataControlError);

    const doc = await ingestUrl("https://docs.example.com/guide", {
      dataControl: { allowRemoteEgress: true },
      fetchImpl: async () =>
        new Response("<html><head><title>Guide</title></head><body><h1>Title</h1><p>Body text</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
    expect(doc.kind).toBe("html");
    expect(doc.metadata.title).toBe("Guide");
    expect(doc.content).toContain("Body text");
  });

  it("supports duplicate upserts, delete by ids/documentId/source/all, and empty/no-match queries", async () => {
    const engine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
    });

    await engine.ingestText("a.md", "Alpha content about vector databases.", "markdown", { tag: "v1" });
    await engine.ingestText("a.md", "Alpha content about vector databases.", "markdown", { tag: "v1" });
    const stats1 = await engine.stats();
    expect(stats1.chunkCount).toBe(1);

    await engine.ingestText("b.md", "Beta content about SQLite indexing.", "markdown", { tag: "v2" });
    const noMatch = await engine.query({ text: "vector", filter: { tag: "nonexistent" } });
    expect(noMatch).toEqual([]);

    const bResults = await engine.query({ text: "SQLite", filter: { tag: "v2" } });
    expect(bResults).toHaveLength(1);
    const delById = await engine.delete({ ids: [bResults[0].id] });
    expect(delById.deleted).toBe(1);

    const delAll = await engine.delete({ all: true });
    expect(delAll.deleted).toBe(1);
    expect((await engine.stats()).chunkCount).toBe(0);
    await engine.close();
  });
});

describe("Adversarial QA: Backend persistence, multi-language graph & error handling", () => {
  it("LocalVectorBackend persists data across close and reopen on disk", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-vec-persist-"));
    const dbPath = path.join(tmp, "vectors.sqlite");
    try {
      const e1 = new RagEngine({
        backend: new LocalVectorBackend({ dbPath }),
        embedder: new LocalHashEmbedder({ dimensions: 64 }),
      });
      await e1.ingestText("persist.md", "Persistent SQLite storage survives restarts.", "markdown");
      await e1.close();

      const e2 = new RagEngine({
        backend: new LocalVectorBackend({ dbPath }),
        embedder: new LocalHashEmbedder({ dimensions: 64 }),
      });
      const stats = await e2.stats();
      expect(stats.documentCount).toBe(1);
      const res = await e2.query("survives restarts");
      expect(res.length).toBeGreaterThan(0);
      expect(res[0].source).toBe("persist.md");
      await e2.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("LocalCodeGraphBackend extracts TS, JS, Python, and Go symbols and persists across reopen", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-graph-persist-"));
    const dbPath = path.join(tmp, "graph.sqlite");
    try {
      const g1 = new LocalCodeGraphBackend({ dbPath });
      const e1 = new RagEngine({ backend: g1 });

      await e1.ingestText("app.ts", 'import { helper } from "./util";\nexport function runApp() { return helper(); }', "code");
      await e1.ingestText("util.js", "export const helper = () => computeScore();", "code");
      await e1.ingestText("worker.py", "import os\ndef process_job(x):\n    return helper(x)", "code");
      await e1.ingestText("server.go", "func handleHealth() {\n    runApp()\n}", "code");
      await e1.close();

      const g2 = new LocalCodeGraphBackend({ dbPath });
      await g2.initialize();
      const exp = await g2.explore("Who calls helper or runApp?", ["helper", "runApp", "process_job", "handleHealth"], 10);
      const names = new Set(exp.matchedSymbols.map((s) => s.name));
      expect(names.has("runApp")).toBe(true);
      expect(names.has("helper")).toBe(true);
      expect(names.has("process_job")).toBe(true);
      expect(names.has("handleHealth")).toBe(true);
      expect(exp.callPaths.some((p) => p.callee === "helper")).toBe(true);
      expect(exp.callPaths.some((p) => p.callee === "runApp")).toBe(true);
      await g2.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("SpannerCgBackend surfaces isError responses cleanly", async () => {
    const backend = new SpannerCgBackend({
      client: {
        async callTool() {
          return { content: [{ type: "text", text: "Spanner instance unavailable" }], isError: true };
        },
        async close() {},
      },
    });
    await backend.initialize();
    await expect(backend.query({ text: "find auth" })).rejects.toThrow("Spanner instance unavailable");
    await backend.close();
  });

  it("Vercel and Azure backends reject cleanly when credentials are missing or API returns HTTP 500", async () => {
    const origPg = process.env.POSTGRES_URL;
    const origVPg = process.env.VERCEL_POSTGRES_URL;
    const origBlob = process.env.BLOB_READ_WRITE_TOKEN;
    const origAzEp = process.env.AZURE_SEARCH_ENDPOINT;
    const origAzKey = process.env.AZURE_SEARCH_API_KEY;
    const origAzPg = process.env.AZURE_POSTGRES_URL;

    delete process.env.POSTGRES_URL;
    delete process.env.VERCEL_POSTGRES_URL;
    delete process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.AZURE_SEARCH_ENDPOINT;
    delete process.env.AZURE_SEARCH_API_KEY;
    delete process.env.AZURE_POSTGRES_URL;

    try {
      await expect(new VercelPgVectorBackend().initialize()).rejects.toThrow(/connection string/i);
      await expect(new AzurePgVectorBackend().initialize()).rejects.toThrow(/connection string/i);
      await expect(new VercelBlobBackend().initialize()).rejects.toThrow(/BLOB_READ_WRITE_TOKEN/i);
      await expect(new AzureAiSearchBackend().initialize()).rejects.toThrow(/endpoint and apiKey/i);

      const failFetch: typeof fetch = async () => new Response("Internal Server Error", { status: 500 });
      await expect(
        new VercelBlobBackend({ token: "tok", fetchImpl: failFetch }).initialize(),
      ).rejects.toThrow(/500/);
      await expect(
        new AzureAiSearchBackend({
          endpoint: "https://demo.search.windows.net",
          apiKey: "key",
          fetchImpl: failFetch,
        }).initialize(),
      ).rejects.toThrow(/500/);
    } finally {
      if (origPg !== undefined) process.env.POSTGRES_URL = origPg;
      if (origVPg !== undefined) process.env.VERCEL_POSTGRES_URL = origVPg;
      if (origBlob !== undefined) process.env.BLOB_READ_WRITE_TOKEN = origBlob;
      if (origAzEp !== undefined) process.env.AZURE_SEARCH_ENDPOINT = origAzEp;
      if (origAzKey !== undefined) process.env.AZURE_SEARCH_API_KEY = origAzKey;
      if (origAzPg !== undefined) process.env.AZURE_POSTGRES_URL = origAzPg;
    }
  });
});

describe("Adversarial QA: Harness guards, tool errors & RBAC scoping", () => {
  it("executes multi-step tool loop, handles thrown tool errors, unknown tools, and maxIterations guard", async () => {
    let step = 0;
    const multiStepModel = new MockModel(async () => {
      step++;
      if (step === 1) {
        return {
          content: "",
          toolCalls: [
            { id: "c1", name: "flaky_tool", arguments: {} },
            { id: "c2", name: "does_not_exist", arguments: {} },
          ],
        };
      }
      if (step === 2) {
        return {
          content: "",
          toolCalls: [{ id: "c3", name: "good_tool", arguments: { x: 42 } }],
        };
      }
      return { content: "Completed after recovering from errors." };
    });

    const harness = new AgentHarness({
      model: multiStepModel,
      tools: [
        {
          name: "flaky_tool",
          description: "Always throws",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            throw new Error("boom from flaky_tool");
          },
        },
        {
          name: "good_tool",
          description: "Returns x*2",
          parameters: { type: "object", properties: { x: { type: "number" } } },
          execute: async (args) => ({ doubled: Number(args.x) * 2 }),
        },
      ],
    });

    const res = await harness.run("Run tools");
    expect(res.answer).toBe("Completed after recovering from errors.");
    expect(res.iterations).toBe(3);
    expect(res.trace.some((t) => t.toolName === "flaky_tool" && t.error?.includes("boom"))).toBe(true);
    expect(res.trace.some((t) => t.toolName === "does_not_exist" && t.error?.includes("Unknown tool"))).toBe(true);
    expect(res.trace.some((t) => t.toolName === "good_tool" && t.toolResultPreview?.includes("84"))).toBe(true);
    await harness.close();

    // Test maxIterations guard stops infinite tool loops
    const loopingModel = new MockModel(async () => ({
      content: "",
      toolCalls: [{ id: "loop", name: "noop", arguments: {} }],
    }));
    const boundedHarness = new AgentHarness({
      model: loopingModel,
      maxIterations: 3,
      tools: [
        {
          name: "noop",
          description: "No-op",
          parameters: { type: "object", properties: {} },
          execute: async () => "ok",
        },
      ],
    });
    const bounded = await boundedHarness.run("Loop forever");
    expect(bounded.iterations).toBe(3);
    await boundedHarness.close();
  });

  it("enforces per-collection and per-backend RBAC allowlists", async () => {
    const auditLogger = new AuditLogger({ enabled: true, logPath: ":memory:" });
    const ac = new AccessControlManager({
      enabled: true,
      auditLogger,
      users: [
        {
          id: "scoped-user",
          roles: ["writer"],
          apiKey: "scoped-key",
          allowedCollections: ["engineering"],
          allowedBackends: ["local-vector"],
        },
      ],
    });

    const allowedEngine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
      collection: "engineering",
      accessControl: ac,
      auditLogger,
    });
    await allowedEngine.ingestText("eng.md", "Engineering spec", "markdown", {}, { apiKey: "scoped-key" });

    const deniedCollectionEngine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
      collection: "hr-payroll",
      accessControl: ac,
      auditLogger,
    });
    await expect(
      deniedCollectionEngine.query("salary", { apiKey: "scoped-key" }),
    ).rejects.toThrow(AccessDeniedError);

    const deniedBackendEngine = new RagEngine({
      backend: new LocalCodeGraphBackend({ dbPath: ":memory:" }),
      collection: "engineering",
      accessControl: ac,
      auditLogger,
    });
    await expect(
      deniedBackendEngine.query("symbol", { apiKey: "scoped-key" }),
    ).rejects.toThrow(AccessDeniedError);

    expect(auditLogger.summarize().byStatus.denied).toBe(2);
    await allowedEngine.close();
    await deniedCollectionEngine.close();
    await deniedBackendEngine.close();
  });
});

describe("Adversarial QA: Governance env vars, disk persistence & SystemReporter", () => {
  it("persists audit and cost logs to disk, filters events, and honors env toggles", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-gov-"));
    const auditPath = path.join(tmp, "audit.jsonl");
    const costPath = path.join(tmp, "usage.jsonl");
    const prevPricing = process.env.AI_FRAMEWORK_MODEL_PRICING_JSON;
    process.env.AI_FRAMEWORK_MODEL_PRICING_JSON = JSON.stringify({
      "custom-llm": { inputPerMillion: 10, outputPerMillion: 20 },
    });

    try {
      const audit = new AuditLogger({ enabled: true, logPath: auditPath });
      audit.record({ eventType: "query", actorId: "u1", status: "ok" });
      audit.record({ eventType: "ingest", actorId: "u2", status: "ok" });
      audit.record({ eventType: "access.denied", actorId: "u3", status: "denied" });

      // Reopen from disk
      const audit2 = new AuditLogger({ enabled: true, logPath: auditPath });
      expect(audit2.readEvents({ status: "denied" })).toHaveLength(1);
      expect(audit2.readEvents({ actorId: "u1" })).toHaveLength(1);
      expect(audit2.readEvents({ limit: 2 })).toHaveLength(2);

      // Disabled audit logger records nothing
      const disabledAudit = new AuditLogger({ enabled: false, logPath: ":memory:" });
      expect(disabledAudit.record({ eventType: "query", actorId: "u1", status: "ok" })).toBeNull();

      // CostMeter with env pricing + disk persistence
      const meter = new CostMeter({ enabled: true, logPath: costPath });
      meter.record({
        model: "custom-llm",
        operation: "chat",
        actorId: "u1",
        collection: "sales",
        inputTokens: 100_000,
        outputTokens: 50_000,
      });

      const meter2 = new CostMeter({ enabled: true, logPath: costPath });
      const report = meter2.getReport();
      // 0.1M * $10 + 0.05M * $20 = $1 + $1 = $2.00
      expect(report.totalEstimatedCostUsd).toBeCloseTo(2.0, 5);
      expect(report.byModel["custom-llm"].totalTokens).toBe(150_000);
      expect(meter2.toCsv()).toContain("custom-llm,chat,u1,sales,100000,50000,150000,2");

      // SystemReporter including MCP metrics
      const mcp = new McpServerBuilder({ name: "rep-mcp", version: "0.1.0" });
      const engine = new RagEngine({ backend: new LocalVectorBackend({ dbPath: ":memory:" }) });
      const reporter = new SystemReporter({ engine, auditLogger: audit2, costMeter: meter2, mcpServer: mcp });
      const jsonReport = await reporter.generateReport();
      expect(jsonReport.mcp?.totalCalls).toBe(0);
      const md = await reporter.toMarkdown();
      expect(md).toContain("## MCP Server Metrics");
      await engine.close();
    } finally {
      if (prevPricing === undefined) delete process.env.AI_FRAMEWORK_MODEL_PRICING_JSON;
      else process.env.AI_FRAMEWORK_MODEL_PRICING_JSON = prevPricing;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
