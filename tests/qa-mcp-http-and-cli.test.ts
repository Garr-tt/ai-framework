import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
  LocalVectorBackend,
  McpServerBuilder,
  RagEngine,
  createRagMcpServer,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "dist/cli/cli.js");

describe("Adversarial QA: MCP Streamable HTTP transport, caching, coalescing & RBAC", () => {
  it("runs Streamable HTTP MCP server end-to-end with caching, in-flight coalescing, and output budgeting", async () => {
    let executions = 0;
    const builder = new McpServerBuilder({
      name: "qa-http-mcp",
      version: "0.1.0",
      defaultMaxOutputChars: 140,
      defaultCacheTtlMs: 60_000,
    });

    builder.tool({
      name: "slow_lookup",
      description: "Delayed read-only lookup for cache & coalescing verification",
      inputSchema: { key: z.string() },
      annotations: { readOnlyHint: true, idempotentHint: true },
      cacheable: true,
      coalesceInFlight: true,
      handler: async ({ key }) => {
        executions++;
        await new Promise((r) => setTimeout(r, 40));
        return { text: `Result for ${key}: ` + "X".repeat(300) };
      },
    });

    const server = await builder.startHttp({ port: 0, host: "127.0.0.1", path: "/mcp" });
    const client = new Client({ name: "qa-http-client", version: "0.1.0" }, { capabilities: {} });

    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));

      const tools = await client.listTools();
      expect(tools.tools.some((t) => t.name === "slow_lookup")).toBe(true);

      // 1. Concurrent identical calls -> should coalesce into 1 execution
      const [r1, r2, r3] = await Promise.all([
        client.callTool({ name: "slow_lookup", arguments: { key: "alpha" } }),
        client.callTool({ name: "slow_lookup", arguments: { key: "alpha" } }),
        client.callTool({ name: "slow_lookup", arguments: { key: "alpha" } }),
      ]);
      expect(executions).toBe(1);
      expect(builder.getMetrics().coalescedCalls).toBe(2);

      // Verify output budget truncation
      const text1 = (r1.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(text1.length).toBeLessThanOrEqual(140);
      expect(text1).toContain("Output truncated");
      expect((r2.content as Array<{ type: string; text?: string }>)[0]?.text).toBe(text1);
      expect((r3.content as Array<{ type: string; text?: string }>)[0]?.text).toBe(text1);

      // 2. Subsequent call with same key -> should hit LRU/TTL cache
      await client.callTool({ name: "slow_lookup", arguments: { key: "alpha" } });
      expect(executions).toBe(1);
      expect(builder.getMetrics().cacheHits).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("enforces RBAC on RAG MCP server over Streamable HTTP", async () => {
    const ac = new AccessControlManager({
      enabled: true,
      users: [{ id: "reader1", roles: ["reader"], apiKey: "mcp-reader-key" }],
    });
    const engine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
      accessControl: ac,
    });
    const mcp = createRagMcpServer(engine, { accessControl: ac });
    const server = await mcp.startHttp({ port: 0, host: "127.0.0.1", path: "/mcp" });
    const client = new Client({ name: "qa-rbac-client", version: "0.1.0" }, { capabilities: {} });

    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));

      // Missing API key -> isError: true
      const denied = await client.callTool({ name: "rag_stats", arguments: {} });
      expect(denied.isError).toBe(true);

      // Reader cannot ingest -> isError: true
      const writeDenied = await client.callTool({
        name: "rag_ingest_text",
        arguments: { source: "x.md", content: "secret", apiKey: "mcp-reader-key" },
      });
      expect(writeDenied.isError).toBe(true);

      // Reader can read stats -> succeeds
      const allowed = await client.callTool({
        name: "rag_stats",
        arguments: { apiKey: "mcp-reader-key" },
      });
      expect(allowed.isError).toBeFalsy();
    } finally {
      await client.close();
      await server.close();
      await engine.close();
    }
  });
});

describe("Adversarial QA: CLI subcommands and error cases", () => {
  async function runCli(args: string[], cwd: string, envExtra: Record<string, string> = {}) {
    try {
      const res = await execFileAsync(process.execPath, [cliPath, ...args], {
        cwd,
        env: { ...process.env, ...envExtra },
      });
      return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { exitCode: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("handles error cases cleanly (missing file, invalid backend, unknown command, missing args, denied API key)", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-cli-err-"));
    try {
      const help = await runCli(["help"], tmp);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("AI Framework CLI");

      const unknown = await runCli(["not-a-command"], tmp);
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stderr).toContain("Unknown command");

      const missingTarget = await runCli(["ingest"], tmp);
      expect(missingTarget.exitCode).not.toBe(0);

      const missingFile = await runCli(["ingest", "./does-not-exist-12345.md"], tmp);
      expect(missingFile.exitCode).not.toBe(0);

      const invalidBackend = await runCli(["stats", "--backend", "nonexistent-db"], tmp);
      expect(invalidBackend.exitCode).not.toBe(0);
      expect(invalidBackend.stderr).toContain("Unknown storage backend");

      const deniedKey = await runCli(["stats", "--api-key", "wrong-key"], tmp, {
        AI_FRAMEWORK_ACCESS_CONTROL_ENABLED: "true",
        AI_FRAMEWORK_ACCESS_POLICY_JSON: JSON.stringify([
          { id: "admin1", roles: ["admin"], apiKey: "real-key" },
        ]),
      });
      expect(deniedKey.exitCode).not.toBe(0);
      expect(deniedKey.stderr).toContain("Access denied");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
