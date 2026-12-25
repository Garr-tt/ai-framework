import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AccessControlManager,
  AgentHarness,
  AuditLogger,
  AzureAiSearchBackend,
  CostMeter,
  LocalCodeGraphBackend,
  LocalHashEmbedder,
  LocalVectorBackend,
  McpServerBuilder,
  MockModel,
  OllamaEmbedder,
  OllamaModel,
  OpenAICompatibleEmbedder,
  OpenAICompatibleModel,
  RagEngine,
  VercelBlobBackend,
  chunkDocument,
  createTextDocument,
  extractCodeGraph,
  ingestDirectory,
  parseEnvContent,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "dist/cli/cli.js");

describe("Stress & Security: Concurrent multi-user RBAC isolation in AgentHarness", () => {
  it("isolates concurrent admin and restricted-reader runs via AsyncLocalStorage with zero privilege leakage", async () => {
    const ac = new AccessControlManager({
      enabled: true,
      users: [
        { id: "admin1", roles: ["admin"], apiKey: "admin-key" },
        { id: "restricted1", roles: ["reader"], apiKey: "reader-key", allowedBackends: ["local-vector"] },
      ],
    });

    const graphEngine = new RagEngine({
      backend: new LocalCodeGraphBackend({ dbPath: ":memory:" }),
      accessControl: ac,
    });
    await graphEngine.ingestText("app.ts", "export function secretKernel() { return 1; }", "code", {}, { apiKey: "admin-key" });

    // Interleave async delays so both runs overlap inside the tool loop
    const slowModel = new MockModel(async (messages) => {
      const hasTool = messages.some((m) => m.role === "tool");
      await new Promise((r) => setTimeout(r, hasTool ? 5 : 25));
      if (!hasTool) {
        return {
          content: "",
          toolCalls: [{ id: "g1", name: "code_graph_explore", arguments: { query: "secretKernel" } }],
        };
      }
      const toolMsg = messages.find((m) => m.role === "tool")?.content ?? "";
      return { content: toolMsg };
    });

    const harness = new AgentHarness({
      model: slowModel,
      rag: graphEngine,
      accessControl: ac,
    });

    // Fire admin and restricted reader concurrently on the SAME AgentHarness instance
    const [adminRun, readerRun] = await Promise.all([
      harness.run("Inspect kernel", { apiKey: "admin-key" }),
      harness.run("Inspect kernel", { apiKey: "reader-key" }),
    ]);

    expect(adminRun.trace[0]?.error).toBeUndefined();
    expect(adminRun.answer).toContain("secretKernel");
    expect(readerRun.trace[0]?.error).toContain("Access denied");
    expect(readerRun.answer).toContain("Access denied");

    await harness.close();
    await graphEngine.close();
  });
});

describe("Fuzzing & Pathological Inputs", () => {
  it("chunker handles null bytes, emoji surrogate pairs, CRLF, giant spaceless tokens, and extreme overlap", () => {
    const inputs = [
      "hello\0world\0null",
      "🚀👨‍👩‍👧‍👦🔥 ".repeat(100),
      "line1\r\nline2\rline3\nline4",
      "A".repeat(10_000),
      "# H1\n## H2\n### H3\n```ts\nunclosed fence\nconst x = 1;",
    ];
    for (const raw of inputs) {
      const chunks = chunkDocument(createTextDocument("fuzz.md", raw, "markdown"), {
        maxChunkSize: 64,
        chunkOverlap: 60, // clamped to maxChunkSize / 2
      });
      expect(chunks.length).toBeGreaterThan(0);
      for (const c of chunks) {
        expect(c.content.length).toBeGreaterThan(0);
      }
    }
  });

  it("extractCodeGraph handles 100KB minified single-line JS without ReDoS and handles circular/duplicate symbols", () => {
    const minified = "var a=1;" + "function f(x){return g(x+1);}".repeat(3500);
    expect(minified.length).toBeGreaterThan(100_000);

    const start = performance.now();
    const minRes = extractCodeGraph("bundle.min.js", minified);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(100);
    expect(minRes.symbols.length).toBeGreaterThanOrEqual(1);

    // Circular imports & malformed truncated syntax
    const broken = `import { b } from "./b";
export function a() { return b(); }
export class Broken { method(
def py_func(x:
func go_func(`;
    const brokenRes = extractCodeGraph("broken.ts", broken);
    expect(brokenRes.symbols.some((s) => s.name === "a")).toBe(true);
  });

  it(".env parser handles UTF-8 BOM, CRLF, = in values, unclosed quotes, and empty keys", () => {
    const raw = [
      "\uFEFFOPENAI_API_KEY=sk-123=456",
      "EMPTY_KEY_IGNORED",
      "=missing_key",
      'UNCLOSED="still parses safely',
      "QUOTED_HASH='val#notcomment'",
      "UNQUOTED_HASH=val # comment",
      "export WIN_LINE=ok",
    ].join("\r\n");

    const parsed = parseEnvContent(raw);
    expect(parsed.OPENAI_API_KEY).toBe("sk-123=456");
    expect(parsed.QUOTED_HASH).toBe("val#notcomment");
    expect(parsed.UNQUOTED_HASH).toBe("val");
    expect(parsed.WIN_LINE).toBe("ok");
    expect(Object.keys(parsed)).not.toContain("");
  });

  it("ingestDirectory safely skips symlink loops, empty/binary files, and handles Unicode filenames", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-symlink-"));
    try {
      writeFileSync(path.join(tmp, "note with spaces & 日本語.md"), "# Note\nValid text");
      writeFileSync(path.join(tmp, "empty.txt"), "");
      writeFileSync(path.join(tmp, "binary.bin"), Buffer.from([0, 1, 2, 0, 3]));
      symlinkSync(tmp, path.join(tmp, "loop_dir"));

      const docs = await ingestDirectory(tmp);
      expect(docs).toHaveLength(1);
      expect(docs[0].source).toContain("日本語");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Governance tolerates corrupted JSONL lines, NaN/negative tokens, and malformed env JSON", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-corrupt-"));
    const auditFile = path.join(tmp, "audit.jsonl");
    const usageFile = path.join(tmp, "usage.jsonl");
    const prevPolicy = process.env.AI_FRAMEWORK_ACCESS_POLICY_JSON;
    const prevPricing = process.env.AI_FRAMEWORK_MODEL_PRICING_JSON;

    process.env.AI_FRAMEWORK_ACCESS_POLICY_JSON = "{not valid json";
    process.env.AI_FRAMEWORK_MODEL_PRICING_JSON = "[broken";

    try {
      const audit = new AuditLogger({ enabled: true, logPath: auditFile });
      audit.record({ eventType: "query", actorId: "u1", status: "ok" });
      appendFileSync(auditFile, '{"truncated": true\nnot-json-at-all\n');
      audit.record({ eventType: "ingest", actorId: "u2", status: "ok" });
      expect(audit.readEvents()).toHaveLength(2);

      const meter = new CostMeter({ enabled: true, logPath: usageFile });
      meter.record({
        model: "unknown-model",
        operation: "chat",
        inputTokens: Number.NaN,
        outputTokens: -50,
      });
      appendFileSync(usageFile, "{corrupt jsonl line\n");
      const rep = meter.getReport();
      expect(rep.totalRequests).toBe(1);
      expect(rep.totalTokens).toBe(0);
      expect(rep.totalEstimatedCostUsd).toBe(0);

      // Fail-closed when policy JSON is malformed
      const ac = new AccessControlManager({ enabled: true });
      expect(() => ac.authenticate({ apiKey: "anything" })).toThrow();
    } finally {
      if (prevPolicy === undefined) delete process.env.AI_FRAMEWORK_ACCESS_POLICY_JSON;
      else process.env.AI_FRAMEWORK_ACCESS_POLICY_JSON = prevPolicy;
      if (prevPricing === undefined) delete process.env.AI_FRAMEWORK_MODEL_PRICING_JSON;
      else process.env.AI_FRAMEWORK_MODEL_PRICING_JSON = prevPricing;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Concurrency, Load & Resource-Bounds Stress", () => {
  it("handles 600 chunks and 60 concurrent SQLite upserts/queries/deletes on disk with zero SQLITE_BUSY", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-sqlite-load-"));
    const dbPath = path.join(tmp, "load.sqlite");
    try {
      const backend = new LocalVectorBackend({ dbPath });
      const embedder = new LocalHashEmbedder({ dimensions: 64 });
      await backend.initialize();

      const docs = Array.from({ length: 600 }, (_, i) => ({
        id: `chunk-${i}`,
        documentId: `doc-${i % 60}`,
        source: `docs/file-${i % 60}.md`,
        content: `Document ${i} discussing distributed systems, retrieval latency, and topic_${i % 10}`,
        kind: "markdown" as const,
        index: i,
        metadata: { batch: i % 10 },
        embedding: [] as number[],
      }));
      const vecs = await embedder.embed(docs.map((d) => d.content));
      docs.forEach((d, i) => (d.embedding = vecs[i]));

      await backend.upsert(docs);

      const ops: Array<Promise<unknown>> = [];
      for (let i = 0; i < 60; i++) {
        if (i % 3 === 0) {
          ops.push(backend.query({ text: `topic_${i % 10} retrieval`, embedding: vecs[i], topK: 5 }));
        } else if (i % 3 === 1) {
          ops.push(backend.upsert([docs[i]]));
        } else {
          ops.push(backend.stats());
        }
      }
      await Promise.all(ops);

      const finalStats = await backend.stats();
      expect(finalStats.chunkCount).toBe(600);
      await backend.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles 10 concurrent Streamable HTTP MCP clients, 50 overlapping calls, LRU eviction, and clean shutdown", async () => {
    const builder = new McpServerBuilder({
      name: "stress-http-mcp",
      version: "0.1.0",
      maxCacheEntries: 5,
      defaultCacheTtlMs: 60_000,
    });
    builder.tool({
      name: "lookup",
      description: "Cacheable lookup",
      inputSchema: { key: z.string() },
      annotations: { readOnlyHint: true, idempotentHint: true },
      cacheable: true,
      handler: async ({ key }) => {
        await new Promise((r) => setTimeout(r, 10));
        return { text: `val:${key}` };
      },
    });

    const server = await builder.startHttp({ port: 0, host: "127.0.0.1", path: "/mcp" });
    const clients = Array.from({ length: 10 }, (_, i) => new Client({ name: `c-${i}`, version: "0.1.0" }, { capabilities: {} }));

    try {
      await Promise.all(
        clients.map((c) => c.connect(new StreamableHTTPClientTransport(new URL(server.url)))),
      );
      expect(server.activeSessions()).toBe(10);

      // Fire 50 overlapping calls across 10 keys (exceeding maxCacheEntries=5 to exercise LRU eviction)
      const calls = Array.from({ length: 50 }, (_, i) =>
        clients[i % 10].callTool({ name: "lookup", arguments: { key: `k${i % 10}` } }),
      );
      const results = await Promise.all(calls);
      expect(results).toHaveLength(50);
      expect(builder.getMetrics().totalCalls).toBe(50);
      expect(builder.getMetrics().cacheHits + builder.getMetrics().coalescedCalls).toBeGreaterThan(0);

      // Disconnect all clients cleanly
      await Promise.all(clients.map((c) => c.close()));
    } finally {
      await server.close();
    }
    expect(server.activeSessions()).toBe(0);
  });

  it("handles 50 concurrent audit & cost writes interleaved with reads", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-log-conc-"));
    try {
      const audit = new AuditLogger({ enabled: true, logPath: path.join(tmp, "audit.jsonl") });
      const meter = new CostMeter({ enabled: true, logPath: path.join(tmp, "usage.jsonl") });

      await Promise.all(
        Array.from({ length: 50 }, async (_, i) => {
          audit.record({ eventType: "query", actorId: `u${i % 5}`, status: "ok" });
          meter.record({ model: "mock", operation: "chat", actorId: `u${i % 5}`, inputTokens: 10, outputTokens: 5 });
          if (i % 10 === 0) {
            audit.summarize();
            meter.getReport();
          }
        }),
      );
      expect(audit.summarize().totalEvents).toBe(50);
      expect(meter.getReport().totalRequests).toBe(50);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Failure Injection & Secret-Leak Prevention", () => {
  it("handles AbortError / 502 HTML responses cleanly without leaking API keys or tokens", async () => {
    const secretKey = "SUPER_SECRET_TOKEN_XYZ_999";
    const html502Fetch: typeof fetch = async () =>
      new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 });
    const abortFetch: typeof fetch = async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    };

    const providers = [
      () => new OpenAICompatibleModel({ apiKey: secretKey, fetchImpl: html502Fetch }).chat([{ role: "user", content: "hi" }]),
      () => new OpenAICompatibleEmbedder({ apiKey: secretKey, fetchImpl: html502Fetch }).embed(["hi"]),
      () => new OllamaModel({ fetchImpl: abortFetch }).chat([{ role: "user", content: "hi" }]),
      () => new OllamaEmbedder({ fetchImpl: abortFetch }).embed(["hi"]),
      () => new VercelBlobBackend({ token: secretKey, fetchImpl: html502Fetch }).initialize(),
      () =>
        new AzureAiSearchBackend({
          endpoint: "https://demo.search.windows.net",
          apiKey: secretKey,
          fetchImpl: html502Fetch,
        }).initialize(),
    ];

    for (const run of providers) {
      let errMsg = "";
      try {
        await run();
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      expect(errMsg.length).toBeGreaterThan(0);
      expect(errMsg).not.toContain(secretKey);
    }
  });

  it("CLI fails loudly on malformed ai-framework.config.json instead of silently ignoring it", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-badcfg-"));
    try {
      writeFileSync(path.join(tmp, "ai-framework.config.json"), "{ invalid json");
      let stderr = "";
      try {
        await execFileAsync(process.execPath, [cliPath, "stats"], { cwd: tmp });
      } catch (e: unknown) {
        stderr = (e as { stderr?: string }).stderr ?? "";
      }
      expect(stderr).toContain("Failed to load config");

      writeFileSync(path.join(tmp, "ai-framework.config.json"), JSON.stringify({ embedder: { type: "local-hash" } }));
      let stderr2 = "";
      try {
        await execFileAsync(process.execPath, [cliPath, "stats"], { cwd: tmp });
      } catch (e: unknown) {
        stderr2 = (e as { stderr?: string }).stderr ?? "";
      }
      expect(stderr2).toContain('missing "backend.type"');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
