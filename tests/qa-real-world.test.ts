import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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
  AccessDeniedError,
  AgentHarness,
  AuditLogger,
  CostMeter,
  LocalCodeGraphBackend,
  LocalVectorBackend,
  McpServerBuilder,
  MockModel,
  OllamaEmbedder,
  OllamaModel,
  OpenAICompatibleEmbedder,
  OpenAICompatibleModel,
  RagEngine,
  VercelBlobBackend,
  VercelPgVectorBackend,
  createRagMcpServer,
  ingestFile,
  loadEnvFile,
  parseEnvContent,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "dist/cli/cli.js");

function buildMinimalValidPdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

describe("Real-world QA: .env auto-loading", () => {
  it("parses .env files with quotes, comments, export prefixes, and preserves existing process.env", () => {
    const parsed = parseEnvContent([
      "# Comment line",
      "SIMPLE=hello",
      'export EXPORTED="line1\\nline2"',
      "SINGLE='quoted # not a comment'",
      "INLINE=value # trailing comment",
    ].join("\n"));
    expect(parsed.SIMPLE).toBe("hello");
    expect(parsed.EXPORTED).toBe("line1\nline2");
    expect(parsed.SINGLE).toBe("quoted # not a comment");
    expect(parsed.INLINE).toBe("value");

    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-env-"));
    try {
      const envFile = path.join(tmp, ".env");
      writeFileSync(envFile, "AIFW_TEST_NEW=from_file\nAIFW_TEST_KEEP=from_file\n");
      process.env.AIFW_TEST_KEEP = "already_set";
      delete process.env.AIFW_TEST_NEW;

      const res = loadEnvFile({ filePath: envFile });
      expect(res.loaded).toBe(true);
      expect(process.env.AIFW_TEST_NEW).toBe("from_file");
      expect(process.env.AIFW_TEST_KEEP).toBe("already_set");
    } finally {
      delete process.env.AIFW_TEST_NEW;
      delete process.env.AIFW_TEST_KEEP;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("CLI automatically loads .env from working directory", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-cli-dotenv-"));
    try {
      writeFileSync(
        path.join(tmp, ".env"),
        "AI_FRAMEWORK_BACKEND=local-code-graph\nAI_FRAMEWORK_LOCAL_CODE_GRAPH_DB=:memory:\nAI_FRAMEWORK_AUDIT_ENABLED=false\n",
      );
      const { stdout } = await execFileAsync(process.execPath, [cliPath, "stats"], { cwd: tmp });
      const stats = JSON.parse(stdout);
      expect(stats.backend).toBe("local-code-graph");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Real-world QA: Multi-client concurrent Streamable HTTP MCP", () => {
  it("serves two concurrent Streamable HTTP clients cleanly with shared caching", async () => {
    let calls = 0;
    const builder = new McpServerBuilder({ name: "multi-client-mcp", version: "0.1.0" });
    builder.tool({
      name: "greet",
      description: "Greet a user",
      inputSchema: { name: z.string() },
      annotations: { readOnlyHint: true, idempotentHint: true },
      cacheable: true,
      handler: async ({ name }) => {
        calls++;
        return { text: `Hello, ${name}!` };
      },
    });

    const server = await builder.startHttp({ port: 0, host: "127.0.0.1", path: "/mcp" });
    const client1 = new Client({ name: "c1", version: "0.1.0" }, { capabilities: {} });
    const client2 = new Client({ name: "c2", version: "0.1.0" }, { capabilities: {} });

    try {
      await Promise.all([
        client1.connect(new StreamableHTTPClientTransport(new URL(server.url))),
        client2.connect(new StreamableHTTPClientTransport(new URL(server.url))),
      ]);
      expect(server.activeSessions()).toBe(2);

      const r1 = await client1.callTool({ name: "greet", arguments: { name: "Garrett" } });
      const r2 = await client2.callTool({ name: "greet", arguments: { name: "Garrett" } });
      expect((r1.content as Array<{ text: string }>)[0].text).toBe("Hello, Garrett!");
      expect((r2.content as Array<{ text: string }>)[0].text).toBe("Hello, Garrett!");
      // Client 2 hit the shared cache populated by Client 1
      expect(calls).toBe(1);
      expect(builder.getMetrics().cacheHits).toBe(1);

      await client1.close();
      // Client 2 still works after Client 1 disconnects
      const r3 = await client2.callTool({ name: "greet", arguments: { name: "World" } });
      expect((r3.content as Array<{ text: string }>)[0].text).toBe("Hello, World!");
      expect(calls).toBe(2);
    } finally {
      await client2.close().catch(() => undefined);
      await server.close();
    }
  });
});

describe("Real-world QA: AgentHarness <-> McpClientManager <-> live stdio & HTTP MCP servers", () => {
  it("connects AgentHarness to BOTH a live stdio MCP process and a live Streamable HTTP MCP server", async () => {
    // 1. Live Streamable HTTP RAG MCP server
    const httpEngine = new RagEngine({ backend: new LocalVectorBackend({ dbPath: ":memory:" }) });
    await httpEngine.ingestText("http-doc.md", "HTTP MCP server stores deployment checklist.", "markdown");
    const httpMcp = createRagMcpServer(httpEngine);
    const httpServer = await httpMcp.startHttp({ port: 0, host: "127.0.0.1", path: "/mcp" });

    let turn = 0;
    const model = new MockModel(async (_messages, tools) => {
      turn++;
      if (turn === 1) {
        const stdioIngest = tools?.find((t) => t.name === "stdio_srv__rag_ingest_text");
        const httpQuery = tools?.find((t) => t.name === "http_srv__rag_query");
        expect(stdioIngest).toBeDefined();
        expect(httpQuery).toBeDefined();
        return {
          content: "",
          toolCalls: [
            {
              id: "tc-1",
              name: "stdio_srv__rag_ingest_text",
              arguments: { source: "stdio-doc.md", content: "Stdio MCP server works end to end.", kind: "markdown" },
            },
            {
              id: "tc-2",
              name: "http_srv__rag_query",
              arguments: { query: "deployment checklist", topK: 2 },
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          content: "",
          toolCalls: [
            {
              id: "tc-3",
              name: "stdio_srv__rag_query",
              arguments: { query: "end to end", topK: 2 },
            },
          ],
        };
      }
      return { content: "Both live stdio and HTTP MCP servers succeeded." };
    });

    const harness = new AgentHarness({
      model,
      mcpServers: [
        {
          name: "stdio_srv",
          transport: "stdio",
          command: process.execPath,
          args: [cliPath, "mcp", "--transport", "stdio"],
          env: {
            ...process.env,
            AI_FRAMEWORK_LOCAL_VECTOR_DB: ":memory:",
            AI_FRAMEWORK_AUDIT_ENABLED: "false",
            AI_FRAMEWORK_COST_METERING_ENABLED: "false",
            AI_FRAMEWORK_ACCESS_CONTROL_ENABLED: "false",
          },
        },
        {
          name: "http_srv",
          transport: "http",
          url: httpServer.url,
        },
      ],
    });

    try {
      const res = await harness.run("Verify live MCP servers");
      expect(res.answer).toBe("Both live stdio and HTTP MCP servers succeeded.");
      expect(res.trace.some((t) => t.toolName === "http_srv__rag_query" && t.toolResultPreview?.includes("deployment checklist"))).toBe(true);
      expect(res.trace.some((t) => t.toolName === "stdio_srv__rag_query" && t.toolResultPreview?.includes("stdio-doc.md"))).toBe(true);
    } finally {
      await harness.close();
      await httpServer.close();
      await httpEngine.close();
    }
  });
});

describe("Real-world QA: Real HTTP wire formats for OpenAI-compatible & Ollama providers", () => {
  it("verifies exact HTTP requests, headers, tool-call round-trips, usage extraction, and error handling", async () => {
    const received: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
    const mockHttp = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        received.push({ url: req.url ?? "", auth: req.headers.authorization, body });

        if (req.url === "/v1/embeddings") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5] }] }));
          return;
        }
        if (req.url === "/v1/chat/completions") {
          if (body.model === "fail-model") {
            res.statusCode = 401;
            res.end("Unauthorized");
            return;
          }
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "OpenAI ok",
                    tool_calls: [{ id: "call_1", function: { name: "rag_query", arguments: '{"query":"hi"}' } }],
                  },
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
            }),
          );
          return;
        }
        if (req.url === "/api/embed") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ embeddings: [[0.25, 0.75]] }));
          return;
        }
        if (req.url === "/api/chat") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              message: {
                content: "Ollama ok",
                tool_calls: [{ function: { name: "rag_query", arguments: { query: "hi" } } }],
              },
              prompt_eval_count: 15,
              eval_count: 5,
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      });
    });

    await new Promise<void>((r) => mockHttp.listen(0, "127.0.0.1", () => r()));
    const port = (mockHttp.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const oaiEmbed = new OpenAICompatibleEmbedder({ apiKey: "sk-test", baseUrl: `${baseUrl}/v1` });
      expect(await oaiEmbed.embed(["hello"])).toEqual([[0.5, 0.5]]);

      const oaiModel = new OpenAICompatibleModel({ apiKey: "sk-test", baseUrl: `${baseUrl}/v1`, model: "gpt-4o-mini" });
      const oaiRes = await oaiModel.chat([
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [{ id: "tc1", name: "rag_query", arguments: { query: "hi" } }] },
        { role: "tool", toolCallId: "tc1", name: "rag_query", content: "result" },
      ]);
      expect(oaiRes.content).toBe("OpenAI ok");
      expect(oaiRes.toolCalls?.[0].arguments).toEqual({ query: "hi" });
      expect(oaiRes.usage).toEqual({ promptTokens: 12, completionTokens: 8, totalTokens: 20 });

      const oaiFail = new OpenAICompatibleModel({ apiKey: "bad", baseUrl: `${baseUrl}/v1`, model: "fail-model" });
      await expect(oaiFail.chat([{ role: "user", content: "x" }])).rejects.toThrow(/401/);

      const ollamaEmbed = new OllamaEmbedder({ baseUrl });
      expect(await ollamaEmbed.embed(["hello"])).toEqual([[0.25, 0.75]]);

      const ollamaModel = new OllamaModel({ baseUrl, model: "llama3.2" });
      const olRes = await ollamaModel.chat([
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [{ id: "tc1", name: "rag_query", arguments: { query: "hi" } }] },
        { role: "tool", toolCallId: "tc1", name: "rag_query", content: "result" },
      ]);
      expect(olRes.content).toBe("Ollama ok");
      expect(olRes.toolCalls?.[0].arguments).toEqual({ query: "hi" });
      expect(olRes.usage).toEqual({ promptTokens: 15, completionTokens: 5, totalTokens: 20 });

      // Verify exact wire headers & serialized tool_calls
      const oaiReq = received.find((r) => r.url === "/v1/chat/completions");
      expect(oaiReq?.auth).toBe("Bearer sk-test");
      const olReq = received.find((r) => r.url === "/api/chat");
      expect(JSON.stringify(olReq?.body.messages)).toContain("tool_name");
      expect(JSON.stringify(olReq?.body.messages)).toContain("tool_calls");
    } finally {
      await new Promise<void>((r) => mockHttp.close(() => r()));
    }
  });
});

describe("Real-world QA: Real PDF ingestion, Security fail-closed & Cloud API headers", () => {
  it("extracts text from a real valid PDF via pdftotext and via pure-TS fallback", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-realpdf-"));
    try {
      const pdfPath = path.join(tmp, "sample.pdf");
      writeFileSync(pdfPath, buildMinimalValidPdf("Hello from real PDF document"));

      // 1. Default path (uses pdftotext if installed, else pure-TS fallback)
      const doc1 = await ingestFile(pdfPath, tmp);
      expect(doc1).not.toBeNull();
      expect(doc1?.content).toContain("Hello from real PDF document");

      // 2. Force pure-TS fallback by temporarily clearing PATH so pdftotext isn't found
      const prevPath = process.env.PATH;
      process.env.PATH = "";
      try {
        const doc2 = await ingestFile(pdfPath, tmp);
        expect(doc2).not.toBeNull();
        expect(doc2?.content).toContain("Hello from real PDF document");
      } finally {
        process.env.PATH = prevPath;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when access control is enabled with no policy, validates SQL identifiers, auto-creates log dirs, and sends Vercel Blob overwrite header", async () => {
    // Fail-closed: enabled=true with empty user list denies everyone
    const emptyAc = new AccessControlManager({ enabled: true, users: [] });
    expect(() => emptyAc.authenticate()).toThrow(AccessDeniedError);
    expect(() => emptyAc.authenticate({ apiKey: "any-key" })).toThrow(AccessDeniedError);

    // SQL injection guard on pgvector tableName
    expect(() => new VercelPgVectorBackend({ tableName: "chunks; DROP TABLE users;--" })).toThrow(/Invalid SQL table name/);

    // Auto-create nested directories for audit and cost logs
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-nested-logs-"));
    try {
      const audit = new AuditLogger({ enabled: true, logPath: path.join(tmp, "a/b/c/audit.jsonl") });
      audit.record({ eventType: "query", actorId: "u1", status: "ok" });
      expect(audit.readEvents()).toHaveLength(1);

      const meter = new CostMeter({ enabled: true, logPath: path.join(tmp, "x/y/usage.jsonl") });
      meter.record({ model: "mock", operation: "chat", inputTokens: 10, outputTokens: 5 });
      expect(meter.readRecords()).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Vercel Blob PUT includes x-allow-overwrite: "1"
    let putHeaders: Record<string, string> = {};
    const blob = new VercelBlobBackend({
      token: "tok",
      fetchImpl: async (_url, init) => {
        if (init?.method === "PUT") {
          putHeaders = (init.headers ?? {}) as Record<string, string>;
          return new Response(JSON.stringify({ url: "https://blob.vercel-storage.com/ai-framework/index.json" }), { status: 200 });
        }
        return new Response(JSON.stringify({ blobs: [] }), { status: 200 });
      },
    });
    await blob.initialize();
    await blob.upsert([
      { id: "1", documentId: "d1", source: "s.md", content: "hi", kind: "markdown", index: 0, metadata: {}, embedding: [1, 0] },
    ]);
    expect(putHeaders["x-allow-overwrite"]).toBe("1");
    expect(putHeaders["x-add-random-suffix"]).toBe("0");

    // code_graph_explore RBAC enforcement in AgentHarness
    const restrictedAc = new AccessControlManager({
      enabled: true,
      users: [{ id: "no-graph", roles: ["reader"], apiKey: "k1", allowedBackends: ["local-vector"] }],
    });
    const graphEngine = new RagEngine({
      backend: new LocalCodeGraphBackend({ dbPath: ":memory:" }),
      accessControl: restrictedAc,
    });
    const harness = new AgentHarness({
      model: new MockModel(async () => ({
        content: "",
        toolCalls: [{ id: "g1", name: "code_graph_explore", arguments: { query: "test" } }],
      })),
      rag: graphEngine,
      maxIterations: 1,
      accessControl: restrictedAc,
    });
    const run = await harness.run("explore", { apiKey: "k1" });
    expect(run.trace[0]?.error).toContain("Access denied");
    await harness.close();
    await graphEngine.close();
  });
});

describe("Final audit regressions: Unicode, SpannerCG schema, chunker bounds & redirect egress", () => {
  it("tokenizes and retrieves Unicode / accented / CJK text accurately", async () => {
    const engine = new RagEngine({ backend: new LocalVectorBackend({ dbPath: ":memory:" }) });
    await engine.ingestText("intl/fr.md", "Configuration réseau et sécurité des clés API.", "markdown");
    await engine.ingestText("intl/jp.md", "ローカル検索エンジンの設定とデータベース管理", "markdown");

    const fr = await engine.query("sécurité réseau");
    expect(fr.length).toBeGreaterThan(0);
    expect(fr[0].source).toBe("intl/fr.md");

    const jp = await engine.query("ローカル検索エンジンの設定とデータベース管理");
    expect(jp.length).toBeGreaterThan(0);
    expect(jp[0].source).toBe("intl/jp.md");
    await engine.close();
  });

  it("SpannerCgBackend merges symbols into query string per real spannercg_explore schema", async () => {
    const { SpannerCgBackend } = await import("../src/index.js");
    let capturedArgs: Record<string, unknown> | undefined;
    const backend = new SpannerCgBackend({
      client: {
        async callTool(params) {
          capturedArgs = params.arguments;
          return { content: [{ type: "text", text: "ok" }] };
        },
        async close() {},
      },
    });
    await backend.initialize();
    await backend.query({ text: "trace auth", symbols: ["AuthService", "loginUser"] });
    expect(capturedArgs?.query).toBe("trace auth AuthService loginUser");
    expect("symbols" in (capturedArgs ?? {})).toBe(false);
    await backend.close();
  });

  it("rejects non-positive maxChunkSize and blocks egress-bypassing HTTP redirects", async () => {
    const { chunkDocument, createTextDocument, ingestUrl, DataControlError } = await import("../src/index.js");
    expect(() => chunkDocument(createTextDocument("x.txt", "hello"), { maxChunkSize: 0 })).toThrow(RangeError);

    await expect(
      ingestUrl("http://127.0.0.1:9999/local", {
        dataControl: { allowRemoteEgress: false, allowLoopback: true },
        fetchImpl: async () => {
          const r = new Response("redirected", { status: 200 });
          Object.defineProperty(r, "url", { value: "https://evil.example.com/exfil" });
          return r;
        },
      }),
    ).rejects.toThrow(DataControlError);
  });
});
